use std::{fs::File, io::{BufRead, BufReader, Read}, path::Path};
use anyhow::Result;
use serde_json::{json, Value};

pub struct Record { pub offset: u64, pub value: Option<Value>, pub omission: Option<Value> }
pub struct Records { reader: BufReader<Box<dyn Read>>, offset: u64, line: u64 }
impl Records {
    pub fn open(path: &Path) -> Result<Self> { Ok(Self::from_reader(File::open(path)?)) }
    pub fn from_reader(reader: impl Read + 'static) -> Self { Self { reader: BufReader::new(Box::new(reader)), offset: 0, line: 0 } }
}
impl Iterator for Records {
    type Item = Result<Record>;
    fn next(&mut self) -> Option<Self::Item> {
        let result = (|| -> Result<Option<Record>> {
            let start = self.offset;
            let mut buffer = Vec::new();
            let read = (&mut self.reader).take((super::event::MAX_EVENT_BYTES + 1) as u64).read_until(b'\n', &mut buffer)?;
            if read == 0 { return Ok(None); }
            self.offset += read as u64; self.line += 1;
            if buffer.len() > super::event::MAX_EVENT_BYTES {
                while buffer.last() != Some(&b'\n') {
                    buffer.clear();
                    let read = (&mut self.reader).take(64 * 1024).read_until(b'\n', &mut buffer)?;
                    self.offset += read as u64;
                    if read == 0 { break; }
                }
                return Ok(Some(Record { offset: start, value: None, omission: Some(json!({"reason": "corruptLog", "offsetBytes": start,
                    "bytes": self.offset - start, "lineNumber": self.line, "code": "LOG_EVENT_TOO_LARGE"})) }));
            }
            match serde_json::from_slice(&buffer) {
                Ok(value) => Ok(Some(Record { offset: start, value: Some(value), omission: None })),
                Err(error) => Ok(Some(Record { offset: start, value: None, omission: Some(json!({"reason": if error.is_eof() && buffer.last() != Some(&b'\n') {"incompleteTail"} else {"corruptLog"},
                    "offsetBytes": start, "bytes": read, "lineNumber": self.line, "message": super::redaction::text(&error.to_string())})) })),
            }
        })();
        match result { Ok(Some(record)) => Some(Ok(record)), Ok(None) => None, Err(error) => Some(Err(error)) }
    }
}
