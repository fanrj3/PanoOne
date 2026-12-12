//! Bounded, side-effect-free expressions for acquisition plans.

use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Datelike};
use serde_json::{Number, Value, json};
use std::cmp::Ordering;

const MAX_EXPRESSION_BYTES: usize = 4096;
const MAX_NODES: usize = 256;
const MAX_DEPTH: usize = 64;

#[derive(Clone, Copy)]
enum Binary {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Add,
    Sub,
    Mul,
    Div,
}

const OPERATORS: &[(&str, Binary, u8)] = &[
    ("||", Binary::Or, 1),
    ("&&", Binary::And, 2),
    ("==", Binary::Eq, 3),
    ("!=", Binary::Ne, 3),
    ("<=", Binary::Le, 4),
    (">=", Binary::Ge, 4),
    ("<", Binary::Lt, 4),
    (">", Binary::Gt, 4),
    ("+", Binary::Add, 5),
    ("-", Binary::Sub, 5),
    ("*", Binary::Mul, 6),
    ("/", Binary::Div, 6),
];

enum Expression {
    Literal(Value),
    Path(Vec<String>),
    Member(Box<Self>, String),
    Negate(Box<Self>),
    Not(Box<Self>),
    Binary(Binary, Box<Self>, Box<Self>),
    Call(String, Vec<Self>),
}

/// A parsed expression can be evaluated against multiple records.
pub struct TransferExpression(Expression);

impl TransferExpression {
    pub fn parse(input: &str) -> Result<Self> {
        ensure!(
            input.len() <= MAX_EXPRESSION_BYTES,
            "plan expression exceeds 4096 bytes"
        );
        let mut parser = Parser {
            remaining: input,
            nodes: 0,
        };
        let expression = parser.expression(1, 0)?;
        ensure!(
            parser.remaining.trim().is_empty(),
            "unexpected input after plan expression"
        );
        Ok(Self(expression))
    }

    /// The context contains `record`, `settings`, `var`, and any selection bindings.
    pub fn evaluate(&self, context: &Value) -> Result<Value> {
        self.0.evaluate(context)
    }

    pub(super) fn visit_paths(
        &self,
        visit: &mut impl FnMut(&[String]) -> Result<()>,
    ) -> Result<()> {
        self.0.visit_paths(visit)
    }
}

struct Parser<'a> {
    remaining: &'a str,
    nodes: usize,
}

impl<'a> Parser<'a> {
    fn consume(&mut self, prefix: &str) -> bool {
        self.remaining = self.remaining.trim_start();
        if let Some(tail) = self.remaining.strip_prefix(prefix) {
            self.remaining = tail;
            return true;
        }
        false
    }

    fn take_while(&mut self, test: impl Fn(u8) -> bool) -> &'a str {
        let end = self
            .remaining
            .bytes()
            .take_while(|byte| test(*byte))
            .count();
        let (head, tail) = self.remaining.split_at(end);
        self.remaining = tail;
        head
    }

    fn count(&mut self) -> Result<()> {
        self.nodes += 1;
        ensure!(
            self.nodes <= MAX_NODES,
            "plan expression has too many nodes"
        );
        Ok(())
    }

    fn expression(&mut self, precedence: u8, depth: usize) -> Result<Expression> {
        ensure!(depth <= MAX_DEPTH, "plan expression is nested too deeply");
        let mut result = self.primary(depth)?;
        loop {
            self.remaining = self.remaining.trim_start();
            let Some(&(operator, kind, level)) = OPERATORS.iter().find(|(operator, _, level)| {
                *level >= precedence && self.remaining.starts_with(operator)
            }) else {
                break;
            };
            self.remaining = &self.remaining[operator.len()..];
            self.count()?;
            let right = self.expression(level + 1, depth + 1)?;
            result = Expression::Binary(kind, Box::new(result), Box::new(right));
        }
        Ok(result)
    }

    fn primary(&mut self, depth: usize) -> Result<Expression> {
        self.count()?;
        if self.consume("!") {
            return Ok(Expression::Not(Box::new(self.expression(7, depth + 1)?)));
        }
        if self.consume("-") {
            return Ok(Expression::Negate(Box::new(self.expression(7, depth + 1)?)));
        }
        if self.consume("(") {
            let result = self.expression(1, depth + 1)?;
            ensure!(
                self.consume(")"),
                "missing closing parenthesis in plan expression"
            );
            return self.members(result);
        }
        let first = self
            .remaining
            .as_bytes()
            .first()
            .copied()
            .context("expected plan expression")?;
        match first {
            b'0'..=b'9' => self.literal_number(),
            b'\'' | b'"' => self.literal_string(first),
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => self.identifier(depth),
            _ => bail!("unexpected character at start of plan expression"),
        }
    }

    fn literal_number(&mut self) -> Result<Expression> {
        let original = self.remaining;
        self.take_while(|byte| byte.is_ascii_digit());
        if let Some(tail) = self.remaining.strip_prefix('.') {
            self.remaining = tail;
            ensure!(
                !self.take_while(|byte| byte.is_ascii_digit()).is_empty(),
                "expected decimal digits"
            );
        }
        if self.remaining.starts_with(['e', 'E']) {
            self.remaining = &self.remaining[1..];
            if self.remaining.starts_with(['+', '-']) {
                self.remaining = &self.remaining[1..];
            }
            ensure!(
                !self.take_while(|byte| byte.is_ascii_digit()).is_empty(),
                "expected exponent digits"
            );
        }
        let token = &original[..original.len() - self.remaining.len()];
        let value =
            serde_json::from_str::<Number>(token).context("invalid numeric plan literal")?;
        Ok(Expression::Literal(Value::Number(value)))
    }

    fn literal_string(&mut self, quote: u8) -> Result<Expression> {
        let mut result = String::new();
        let mut escape = false;
        for (index, character) in self.remaining[1..].char_indices() {
            if escape {
                result.push(match character {
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    '\\' | '\'' | '"' => character,
                    _ => bail!("unknown escape in plan string"),
                });
                escape = false;
            } else if character as u32 == u32::from(quote) {
                self.remaining = &self.remaining[index + 2..];
                return Ok(Expression::Literal(Value::String(result)));
            } else if character == '\\' {
                escape = true;
            } else {
                result.push(character);
            }
        }
        bail!("unterminated plan string")
    }

    fn identifier(&mut self, depth: usize) -> Result<Expression> {
        let name = self.take_while(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
        match name {
            "true" => return Ok(Expression::Literal(Value::Bool(true))),
            "false" => return Ok(Expression::Literal(Value::Bool(false))),
            "null" => return Ok(Expression::Literal(Value::Null)),
            _ => {}
        }
        if self.consume("(") {
            let mut args = Vec::new();
            if !self.consume(")") {
                loop {
                    args.push(self.expression(1, depth + 1)?);
                    if self.consume(")") {
                        break;
                    }
                    ensure!(self.consume(","), "expected a comma or closing parenthesis");
                }
            }
            check_signature(name, args.len())?;
            return self.members(Expression::Call(name.to_owned(), args));
        }
        let mut path = vec![name.to_owned()];
        while self.consume(".") {
            let part = self.take_while(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
            ensure!(
                !part.is_empty(),
                "expected a member name or array index after '.'"
            );
            self.count()?;
            path.push(part.to_owned());
        }
        Ok(Expression::Path(path))
    }

    fn members(&mut self, mut result: Expression) -> Result<Expression> {
        while self.consume(".") {
            let member = self.take_while(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
            ensure!(
                !member.is_empty(),
                "expected a member name or array index after '.'"
            );
            self.count()?;
            result = Expression::Member(Box::new(result), member.to_owned());
        }
        Ok(result)
    }
}

fn member<'a>(value: &'a Value, key: &str) -> &'a Value {
    match value {
        Value::Object(record) => record.get(key),
        Value::Array(array) => key.parse::<usize>().ok().and_then(|index| array.get(index)),
        _ => None,
    }
    .unwrap_or(&Value::Null)
}

impl Expression {
    fn visit_paths(&self, visit: &mut impl FnMut(&[String]) -> Result<()>) -> Result<()> {
        match self {
            Self::Path(path) => visit(path),
            Self::Member(value, _) | Self::Negate(value) | Self::Not(value) => {
                value.visit_paths(visit)
            }
            Self::Binary(_, left, right) => {
                left.visit_paths(visit)?;
                right.visit_paths(visit)
            }
            Self::Call(_, args) => args.iter().try_for_each(|arg| arg.visit_paths(visit)),
            Self::Literal(_) => Ok(()),
        }
    }

    fn evaluate(&self, context: &Value) -> Result<Value> {
        use Binary::{Add, And, Div, Eq, Ge, Gt, Le, Lt, Mul, Ne, Or, Sub};
        match self {
            Self::Literal(value) => Ok(value.clone()),
            Self::Path(path) => Ok(path
                .iter()
                .fold(context, |value, key| member(value, key))
                .clone()),
            Self::Member(value, key) => Ok(member(&value.evaluate(context)?, key).clone()),
            Self::Negate(value) => number(-numeric(&value.evaluate(context)?)?),
            Self::Not(value) => Ok(Value::Bool(!boolean(&value.evaluate(context)?)?)),
            Self::Binary(And, left, right) => Ok(Value::Bool(
                boolean(&left.evaluate(context)?)? && boolean(&right.evaluate(context)?)?,
            )),
            Self::Binary(Or, left, right) => Ok(Value::Bool(
                boolean(&left.evaluate(context)?)? || boolean(&right.evaluate(context)?)?,
            )),
            Self::Binary(operator, left, right) => {
                let left = left.evaluate(context)?;
                let right = right.evaluate(context)?;
                match operator {
                    Eq | Ne => {
                        let equal = if left.is_number() && right.is_number() {
                            compare(&left, &right) == Some(Ordering::Equal)
                        } else {
                            left == right
                        };
                        Ok(Value::Bool(if matches!(operator, Eq) {
                            equal
                        } else {
                            !equal
                        }))
                    }
                    Lt | Le | Gt | Ge => Ok(Value::Bool(compare(&left, &right).is_some_and(
                        |order| match operator {
                            Lt => order.is_lt(),
                            Le => order.is_le(),
                            Gt => order.is_gt(),
                            Ge => order.is_ge(),
                            _ => unreachable!(),
                        },
                    ))),
                    Add => number(numeric(&left)? + numeric(&right)?),
                    Sub => number(numeric(&left)? - numeric(&right)?),
                    Mul => number(numeric(&left)? * numeric(&right)?),
                    Div => number(numeric(&left)? / numeric(&right)?),
                    And | Or => unreachable!(),
                }
            }
            Self::Call(name, args) if name == "if" => {
                let condition = boolean(&args[0].evaluate(context)?)?;
                args[if condition { 1 } else { 2 }].evaluate(context)
            }
            Self::Call(name, args) if name == "coalesce" => {
                for arg in args {
                    let value = arg.evaluate(context)?;
                    if !value.is_null() {
                        return Ok(value);
                    }
                }
                Ok(Value::Null)
            }
            Self::Call(name, args) => {
                let values = args
                    .iter()
                    .map(|arg| arg.evaluate(context))
                    .collect::<Result<Vec<_>>>()?;
                call(name, &values)
            }
        }
    }
}

fn check_signature(name: &str, args: usize) -> Result<()> {
    let valid = match name {
        "if" => args == 3,
        "coalesce" | "min" | "max" => args >= 1,
        "ceil" | "floor" | "round" | "len" | "utcYear" | "utcMonth" | "utcDay" | "rfc3339"
        | "str" | "isNumber" => args == 1,
        "mod" | "format" => args == 2,
        "fitWithin" => args == 4,
        _ => bail!("unknown plan function {name}"),
    };
    ensure!(valid, "invalid argument count for plan function {name}");
    Ok(())
}

fn numeric(value: &Value) -> Result<f64> {
    value.as_f64().context("plan expression expected a number")
}

fn number(value: f64) -> Result<Value> {
    Number::from_f64(value)
        .map(Value::Number)
        .context("plan computation produced a non-finite number")
}

fn boolean(value: &Value) -> Result<bool> {
    if value.is_null() {
        return Ok(false);
    }
    value
        .as_bool()
        .context("plan expression expected a boolean")
}

pub(super) fn compare(left: &Value, right: &Value) -> Option<Ordering> {
    if let (Some(a), Some(b)) = (left.as_i64(), right.as_i64()) {
        return Some(a.cmp(&b));
    }
    if let (Some(a), Some(b)) = (left.as_u64(), right.as_u64()) {
        return Some(a.cmp(&b));
    }
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64()?.partial_cmp(&b.as_f64()?),
        (Value::String(a), Value::String(b)) => Some(a.cmp(b)),
        _ => None,
    }
}

pub(super) fn text(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Number(value) if value.is_f64() => value.as_f64().unwrap().to_string(),
        value => value.to_string(),
    }
}

fn formatted(args: &[Value]) -> Result<Value> {
    let value = numeric(&args[0])?;
    let spec = args[1]
        .as_str()
        .context("format expects a string specification")?;
    if let Some(width) = spec.strip_prefix('0') {
        let width: usize = width.parse().context("invalid zero-padded plan format")?;
        ensure!(
            width <= 32 && value.fract() == 0.0,
            "invalid zero-padded integer format"
        );
        return Ok(Value::String(format!("{value:0width$.0}")));
    }
    if let Some(decimals) = spec.strip_prefix('.') {
        let decimals: usize = decimals
            .trim_end_matches('f')
            .parse()
            .context("invalid decimal plan format")?;
        ensure!(decimals <= 16, "plan format precision exceeds 16");
        return Ok(Value::String(format!("{value:.decimals$}")));
    }
    bail!("unsupported plan format {spec:?}")
}

fn call(name: &str, args: &[Value]) -> Result<Value> {
    Ok(match name {
        "min" | "max" => {
            let mut numbers = args.iter().map(numeric);
            let first = numbers.next().unwrap()?;
            return number(numbers.try_fold(first, |best, item| {
                let item = item?;
                Ok::<_, anyhow::Error>(if name == "min" {
                    best.min(item)
                } else {
                    best.max(item)
                })
            })?);
        }
        "ceil" => return number(numeric(&args[0])?.ceil()),
        "floor" => return number(numeric(&args[0])?.floor()),
        "round" => return number(numeric(&args[0])?.round()),
        "mod" => return number(numeric(&args[0])?.rem_euclid(numeric(&args[1])?)),
        "len" => json!(match &args[0] {
            Value::Array(value) => value.len(),
            Value::Object(value) => value.len(),
            Value::String(value) => value.chars().count(),
            Value::Null => 0,
            _ => bail!("len expects an array, object or string"),
        }),
        "str" => Value::String(text(&args[0])),
        "isNumber" => Value::Bool(args[0].is_number()),
        "format" => return formatted(args),
        "utcYear" | "utcMonth" | "utcDay" | "rfc3339" => {
            let millis = args[0]
                .as_i64()
                .or_else(|| {
                    let value = args[0].as_f64()?;
                    (value.fract() == 0.0 && value.abs() < i64::MAX as f64).then_some(value as i64)
                })
                .context("plan calendar functions expect integer UTC milliseconds")?;
            let date = DateTime::from_timestamp_millis(millis)
                .context("plan timestamp is out of range")?;
            match name {
                "utcYear" => json!(date.year()),
                "utcMonth" => json!(date.month()),
                "utcDay" => json!(date.day()),
                _ => json!(date.to_rfc3339()),
            }
        }
        "fitWithin" => {
            let sizes = args
                .iter()
                .map(|arg| {
                    numeric(arg).and_then(|value| {
                        ensure!(
                            value.fract() == 0.0 && value >= 0.0 && value <= f64::from(u32::MAX),
                            "invalid plan dimension"
                        );
                        Ok(value as u32)
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let [width, height, box_width, box_height] = sizes[..] else {
                unreachable!()
            };
            ensure!(
                width > 0 && height > 0,
                "plan image dimensions must be positive"
            );
            let (width, height) = super::image_geometry::output_dimensions(
                width,
                height,
                Some(box_width),
                Some(box_height),
            );
            json!({ "width": width, "height": height })
        }
        _ => unreachable!("function was validated when parsing"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evaluate(input: &str) -> Value {
        let context = json!({"record": {"coordinates": [2.13, 48.85]}, "settings": {"width": 100}});
        TransferExpression::parse(input)
            .unwrap()
            .evaluate(&context)
            .unwrap()
    }

    #[test]
    fn evaluates_precedence_paths_and_short_circuiting() {
        assert_eq!(
            evaluate("1 + 2 * 3 == 7 && record.coordinates.1 == 48.85"),
            true
        );
        assert_eq!(
            evaluate("if(settings.width > 0, coalesce(record.width, settings.width), 1 / 0)"),
            100
        );
        assert_eq!(
            evaluate("record.unknown < 2 || record.coordinates.2 == null"),
            true
        );
        assert_eq!(evaluate("false && 1 / 0 == 0"), false);
    }

    #[test]
    fn preserves_transfer_rounding_and_utc_formats() {
        assert_eq!(evaluate("str(round(-2.5))"), "-3");
        assert_eq!(evaluate("mod(-3, 5) == 2"), true);
        assert_eq!(evaluate("format(2, '02')"), "02");
        assert_eq!(evaluate("format(record.coordinates.0, '.1f')"), "2.1");
        assert_eq!(evaluate("utcYear(1704067200000)"), 2024);
        assert_eq!(evaluate("rfc3339(0)"), "1970-01-01T00:00:00+00:00");
        assert_eq!(
            evaluate("fitWithin(2048, 1025, 1000, 1000)"),
            json!({"width": 1000, "height": 500})
        );
        assert_eq!(evaluate("fitWithin(2048, 1025, 1000, 1000).width"), 1000);
    }

    #[test]
    fn rejects_invalid_unbounded_or_nonfinite_expressions() {
        for expression in [
            "",
            "unknown()",
            "if(true, 1)",
            "record.",
            "1 2",
            "'incomplete",
        ] {
            assert!(
                TransferExpression::parse(expression).is_err(),
                "{expression:?}"
            );
        }
        assert!(TransferExpression::parse(&"(".repeat(80)).is_err());
        assert!(TransferExpression::parse(&"1+".repeat(300)).is_err());
        assert!(
            TransferExpression::parse("1/0")
                .unwrap()
                .evaluate(&Value::Null)
                .is_err()
        );
    }
}
