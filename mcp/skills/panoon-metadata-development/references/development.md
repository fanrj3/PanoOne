# PanoOn 元信息扩展开发

## MCP 处理方案

使用 `metadata_flow_export(path, flow)` 保存方案及便携资源，使用 `metadata_flow_import(path)` 验证和读取流程文件。Python 模块加载会执行代码，文件应来自受信任的来源。

需要填写桌面编辑器时，调用 `metadata_desktop_contexts` 选择项目窗口，再通过 `metadata_desktop_flow_get(instanceId, windowId)` 读取完整方案。向 `metadata_desktop_flow_apply` 提供刚读取的 `workspaceDir`、`revision`、`draftRevision`、两个窗口标识、唯一 `requestId` 和 `flow` 或 `flowPath`。`dirty=true` 时需要明确提供 `replaceExisting=true`。

通过 `metadata_desktop_request_status(requestId)` 等待 `completed`，其 `result` 包含实际显示的完整方案。`failed` 表示请求失败，需要根据错误处理。写入只更新编辑器；正式处理使用 `metadata_process` 或桌面执行按钮。用户编辑、项目切换或窗口关闭时，请求会被拒绝。

## 数据与处理接口

每次处理针对一个 provider 和一个输入 revision。Google 与 Mapillary 的 ID 保持字符串。`id`、`provider` 标识输入记录；`source_id` 保存来源 ID。操作必须保留这两个身份字段，返回记录的 ID 需要来自输入，重复次数不能增加。

| 字段 | 含义 |
|---|---|
| `latitude`、`longitude` | 影像坐标，单位为度，使用 WGS84 |
| `location_source` | 坐标来源；`probe`、`search`、`default`、`unknown` 不能作为有效影像坐标 |
| `captured_at` | Mapillary 的 UTC 毫秒时间 |
| `date`、`year`、`month`、`day`、`time_precision` | Google 日期与实际精度；只有年月时不能生成确定的拍摄日期 |
| `sequence`、`sequence_id` | Mapillary sequence 标识 |
| `is_pano` | Mapillary 影像类型布尔值；`true` 表示全景影像，`false` 表示普通影像 |
| `heading` | 朝向角度，零度有效 |
| `width`、`height` | 来源提供的影像尺寸 |
| `capture_type` | Google 采集发现分类，取值为 `current`、`historic`、`adjacent` |
| `field_sources`、`field_validity` | 字段来源与有效性声明 |

使用操作目录读取工具名称、支持来源、参数类型、默认参数和必要字段。输入检查返回实际存在的字段及样例。字段缺失和字段无效由引擎统计为 `unsupported`；符合字段条件但被操作排除的记录统计为 `filtered`。操作执行错误会终止任务。

`apiVersion=1` 的处理接口接收完整记录数组。大型输入需要考虑全量读取和记录副本的内存使用。按 ID 排序的输入数组进入操作，返回数组可以包含筛选后的记录和新增标注。

## 声明操作

```python
from panoon_sdk import Operation, parameter, read_json


def prepare_selection(params, context):
    context.data["settings"] = read_json(context, "settings.json")


def select_records(records, params, context):
    selected = []
    for row in records:
        if row["year"] >= params["minimum_year"]:
            row["selection_label"] = context.data["settings"]["label"]
            selected.append(row)
    return selected


def register_operations(register):
    register(Operation(
        name="user_capture_year",
        labels=("拍摄年份选择", "Capture year selection", "Selección por año", "撮影年の選択"),
        providers=("google", "mapillary"),
        required_fields=("year",),
        defaults={"minimum_year": 2018},
        fields=(parameter("minimum_year", "起始年份", "number", min=1, max=9999, integer=True),),
        prepare=prepare_selection,
        execute=select_records,
        version="1.0.0",
    ))
```

`settings.json` 可以保存 `{"label":"capture-year-selection"}`。仓库的 `examples/metadata-operations/capture-year` 提供可执行示例及清单。

| 接口 | 用途 |
|---|---|
| `validate(params, provider)` | 验证多个参数之间的约束 |
| `prepare(params, context)` | 读取外部文件并准备操作数据 |
| `requirements(params, provider)` | 返回由参数决定的额外必要字段 |
| `record_requirements(row, params, context)` | 返回当前记录不能参与操作的原因数组 |
| `execute(records, params, context)` | 返回结果记录数组 |
| `context.read_file(path)` | 读取 UTF-8 文件并记录文件路径及 SHA256 |
| `read_json(context, path)` | 使用 JSON 解析器读取文件 |
| `read_csv(context, path)` | 使用 CSV 解析器读取记录 |

`parameter` 支持引擎的 `text`、`number`、`file`、`list`、`choice`、`json`、`boolean` 类型。`choice` 需要 `choices`；`number` 可声明 `min`、`max`、`integer`。未声明参数、无效参数和重复操作名称会被拒绝。

相对 `file` 参数与 `context.read_file` 路径以模块所在目录解析。包内辅助 Python 文件使用 `from .helper import function` 导入；各个扩展使用独立模块名称。使用完整的文件路径读取项目之外的参考数据。新增字段保留在处理结果中；CSV 和 GeoJSON 导出采用当前引擎公布的字段规则。

模块在独立的元信息进程中执行，具有当前用户的系统权限。操作函数只处理输入元信息；预览也会执行处理函数，因此自定义函数应通过返回记录表达结果，并使用 `context.read_file` 记录读取依赖。

## 单个 Python 文件

一个 `.py` 文件提供 `register_operations(register)`，即可使用“加载自定义模块”、`--operation-module` 或 API/MCP 的 `operationModules` 数组直接加载。此方式无需 `panoon-extension.json`，使用当前 Python 环境中已存在的依赖。模块的绝对路径和 SHA256 会记录到处理结果。

例如将以下内容保存为 `image_type_note.py`：

```python
from panoon_sdk import Operation, parameter


def select_images(records, params, context):
    selected = []
    for row in records:
        if row["is_pano"] == params["keep_panorama"]:
            row["selection_note"] = "保留全景影像" if row["is_pano"] else "保留普通影像"
            selected.append(row)
    return selected


def register_operations(register):
    register(Operation(
        name="user_image_type_note",
        labels=("影像类型与说明", "Image type and note", "Tipo de imagen y nota", "画像形式と説明"),
        providers=("mapillary",),
        required_fields=("is_pano",),
        defaults={"keep_panorama": True},
        fields=(parameter("keep_panorama", "保留全景影像", "boolean"),),
        execute=select_images,
        version="1.0.0",
    ))
```

将处理步骤写入 `recipe.json`：

```json
[{"name":"user_image_type_note","keep_panorama":true}]
```

使用相同模块路径完成加载、验证、预览和处理：

```powershell
panoon-tui metadata operations --provider mapillary --operation-module D:\PanoOnTools\image_type_note.py
panoon-tui metadata session-validate --workspace D:\StreetView\Example --recipe D:\StreetView\recipe.json --operation-module D:\PanoOnTools\image_type_note.py
panoon-tui metadata session-preview --workspace D:\StreetView\Example --recipe D:\StreetView\recipe.json --operation-module D:\PanoOnTools\image_type_note.py
panoon-tui metadata session-process --workspace D:\StreetView\Example --recipe D:\StreetView\recipe.json --operation-module D:\PanoOnTools\image_type_note.py
```

操作名称、参数和默认值需要来自加载后的目录。后续读取已有处理结果时使用其 revision；对原始数据执行该自定义操作时同时指定模块文件。

## 扩展包与 Python 环境

扩展目录必须包含 `panoon-extension.json`。清单结构由相邻的 [schema](../metadata-extension.schema.json) 定义：

| 清单字段 | 规则 |
|---|---|
| `id` | 小写英文开头，可包含数字、下划线与连字符 |
| `version` | 有效 Python 包版本，例如 `1.0.0` |
| `apiVersion` | 当前为 `1` |
| `entrypoint` | 包内 Python 文件相对路径，必须登记于 `files` |
| `dependencies` | Python 包名称与版本要求数组，使用 PEP 508 格式 |
| `files` | 相对路径到小写 SHA256 的映射，包含 Python 文件和资源 |

文件路径使用 `/`，文件必须位于包目录内。内容变化后计算新 SHA256 并更新扩展版本。安装会复制清单和已登记资源到 `extensionsDir/<id>/<version>`，同一版本不能覆盖。执行前重新核验文件及清单。

`extensionPython` 选择已安装 Python 环境。该环境需要具备软件元信息运行依赖及扩展声明的依赖；执行前会检查真实导入与依赖版本。提供多个扩展时，它们需要共享同一个可用 Python 环境，可以显式指定包含全部依赖的 `extensionPython`。

通过 `createEnvironment=true`、`installDependencies=true` 和 `extensionPython` 创建专用 venv，并使用 pip 安装软件 `requirements.txt` 与扩展依赖。专用环境位于 `extensionsDir/.environments/<id>/<version>`。这两个选项一起使用；未请求安装依赖时直接检查已有环境。安装和处理过程中的临时文件位置遵循进程的 `TMPDIR`、`TEMP`、`TMP` 设置。

Windows 未启用长路径支持时，请选择较短的 `extensionsDir`。依赖安装会在环境内部创建多级目录；超过系统限制时，安装立即报告 `ensurepip` 或 pip 的完整错误，并清理未完成的环境。源码依赖的安装需要对应编译工具。

直接 `.py` 文件继续通过 `operationModules` 使用。自定义代码依赖的资源使用模块目录内的相对路径。

## CLI

以下命令中的路径替换为当前设备的真实路径。`panoon-tui` 需要能够启动随软件提供的元信息运行程序。开发环境可设置 `PANOON_MAPILLARY_PYTHON`。

```powershell
panoon-tui metadata operations --provider google
panoon-tui metadata extension-validate --extension-path D:\PanoOnTools\capture-year
panoon-tui metadata extension-install --extension-path D:\PanoOnTools\capture-year --extensions-dir D:\PanoOnExtensions
panoon-tui metadata extension-list --extensions-dir D:\PanoOnExtensions
panoon-tui metadata session-create --workspace D:\StreetView\Example
panoon-tui metadata session-import --workspace D:\StreetView\Example --provider google --input D:\StreetView\google-metadata.json
panoon-tui metadata session-validate --workspace D:\StreetView\Example --recipe D:\StreetView\recipe.json --extension capture-year@1.0.0 --extensions-dir D:\PanoOnExtensions
panoon-tui metadata session-preview --workspace D:\StreetView\Example --recipe D:\StreetView\recipe.json --extension capture-year@1.0.0 --extensions-dir D:\PanoOnExtensions
panoon-tui metadata session-process --workspace D:\StreetView\Example --recipe D:\StreetView\recipe.json --extension capture-year@1.0.0 --extensions-dir D:\PanoOnExtensions --name YearSelection
```

`recipe.json` 可使用步骤数组：

```json
[{"name":"user_capture_year","minimum_year":2018}]
```

`--recipe` 也接受 `.panoon-flow.json`；流程资源通过同一导入接口核验 SHA256、解析相对路径并加载。`--operation-module` 和 `--extension` 可重复提供。`--revision` 选择输入版本，默认为当前原始数据；`session-process` 返回新 revision。

已有 Mapillary `dataset.json` 数据集继续使用 `metadata import/process/inspect/validate/preview`。桌面项目使用 `session-*` 命令，或者在对应命令中增加 `--session`。

导出指定处理结果：

```powershell
panoon-tui metadata session-export --workspace D:\StreetView\Example --revision RESULT_ID --output-dir D:\StreetView\Exported --formats json,csv,geojson,ids
```

保存和读取可携带流程：

```powershell
panoon-tui metadata flow-export --provider google --recipe D:\StreetView\recipe.json --extension capture-year@1.0.0 --extensions-dir D:\PanoOnExtensions --output-file D:\StreetView\year-selection.panoon-flow.json
panoon-tui metadata flow-import --recipe D:\StreetView\year-selection.panoon-flow.json --extensions-dir D:\PanoOnExtensions
```

流程文件与其资源目录一起复制。读取流程时校验资源 SHA256；执行时通过 `--recipe` 指定该流程文件。

## API 与 MCP

元信息 HTTP 接口位于 `/v1/metadata/`。API 仅接受本机连接，并要求当前控制服务的配对凭据。端点包括 `catalog`、`inspect`、`validate`、`preview`、`process`、`import`、`export`、`extension-install`、`extension-list`、`extension-validate`。请求字段与 Python 元信息请求一致；服务为端点设置对应 `action`。

MCP 工具包括 `metadata_catalog`、`metadata_inspect`、`metadata_validate`、`metadata_preview`、`metadata_process`、`metadata_import`、`metadata_export` 与三个 `metadata_extension_*` 工具。处理任务返回 `jobId`，通过 `metadata_job_status` 或 `/v1/metadata/jobs/<jobId>` 查看结果，通过 `metadata_cancel` 或对应 `/cancel` 取消。调用时根据 MCP 实际公布的 schema 填写参数。

MCP resources 中的 `panoon://metadata/development` 提供本说明，`panoon://metadata/extension-schema` 提供扩展清单 schema，`panoon://metadata/skill` 提供开发流程。

## 真实输入验证

使用真实输入检查必要字段、预览计数、保留 ID、结果标注与依赖记录。验证操作检查声明与输入要求；它不会执行自定义 `execute`。预览执行相同处理函数并返回统计，不创建处理 revision。正式执行保存新 revision 与逐步骤统计。

仓库检查命令：

```powershell
python scripts/tests/test_metadata_extensions_live.py --input D:\StreetView\mapillary-metadata.json
```

检查使用真实 Python 子进程完成安装、模块加载、预览和处理，输出保存在仓库 `.integration`。`--secondary-python` 可以额外验证整次请求转交另一个真实 Python 环境；`--install-environment` 验证创建 venv、安装依赖和使用新环境执行扩展。输出报告包含输入 SHA256 与结果数量。
