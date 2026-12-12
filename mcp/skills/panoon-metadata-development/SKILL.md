---
name: panoon-metadata-development
description: 为 PanoOn 编写、接入和验证元信息处理操作，或使用已有操作处理 Google 与 Mapillary session。适用于扩展包、Python 处理函数、处理流程和对应的 CLI/MCP 调用。
---

读取 [开发说明](references/development.md)，根据当前软件返回的操作目录选择已有工具或编写扩展。需要创建扩展包时同时读取 [扩展清单 schema](metadata-extension.schema.json)。

通过当前可用的 `metadata_*` MCP 工具或 `panoon-tui metadata` 命令读取操作目录、输入记录字段与时间精度。使用返回的参数定义；保留用户选择的 provider、session 和 revision。

已有操作能够完成需求时保存对应处理步骤。需要自定义函数时通过 `panoon_sdk` 声明 `Operation`，登记参数、必要字段和支持的 provider。保留 `id`、`provider` 与来源字段，派生结果使用具有明确意义的新字段。涉及空间分组时明确采样点对应关系与距离分组的依据；涉及日期排序时保留原始时间精度。

单个 `.py` 工具可以通过 `operationModules` 或 CLI `--operation-module` 直接加载。需要登记资源、依赖和共享版本时，交付包含 `panoon-extension.json`、Python 文件和必要资源的扩展包。清单记录版本、依赖及全部文件 SHA256。相对文件路径以模块所在目录解析；包内 JSON、CSV 使用 SDK 提供的读取方法。运行依赖需要在选定 Python 环境中真实可用。

根据选定形式加载 `.py` 文件或安装扩展包，并使用真实输入执行验证、预览与处理。检查保留 ID、排除数量、自定义字段、依赖记录和导出结果。预览不得创建处理 revision；处理结果应当与预览计数一致。对于自定义操作，参数验证不会替代真实执行。

交付工具文件或扩展包、处理流程、输入版本和验证结果。现有任务授权继续有效；仅在新增操作超出授权范围时请求确认。

流程文件通过 `metadata_flow_import`、`metadata_flow_export` 管理。用户要求将方案填入桌面时，使用 `metadata_desktop_contexts` 明确选择窗口，调用 `metadata_desktop_flow_get` 读取当前项目、输入版本、完整方案和 `draftRevision`。调用 `metadata_desktop_flow_apply` 时携带这些值；替换未保存内容需要明确的 `replaceExisting=true`。通过 `metadata_desktop_request_status` 等待完成并核对返回方案。用户继续编辑或切换项目后，需要重新读取当前内容。同一请求使用相同 `requestId` 查询或重试；填写方案完成后按任务授权进行预览或处理。
