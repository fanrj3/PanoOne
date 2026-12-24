# 数据源插件开发指南

在 PanoOne 源码目录中可以运行[本地 JPEG 图片集](../../examples/local-images/README.md)。它包含插件清单、下载参数、按 ID 查询以及自定义文件获取方法。

## 声明数据源

在 `plugin.json` 的 `contributes.sources` 中为每个来源填写一项。使用稳定且唯一的 `namespace`，并在 `activation` 中声明相应的 `onSource:<namespace>`。第三方插件请保留 `google`、`gsv` 和 `mapillary` 给内置来源。插件启用后，桌面端根据以下声明提供入口，停用或卸载后移除相应选项。

- 区域采集需要 `capabilities.discover.region` 包含支持的区域类型，并实现 `source.discover`。声明 `estimate: true` 时还需实现 `source.estimate`。
- 图片下载需要 `capabilities.assets` 包含 `image` 或对应子类型，并通过 `source.resolve` 返回下载计划。每项计划的 `fetch.strategy` 都应出现在 `capabilities.acquire.strategies` 中。
- 按 ID 下载还需声明 `capabilities.ids` 并实现 `source.parseIds`。需要查询记录时声明 `ids.lookup: true` 并实现 `source.lookup`。能够直接使用 ID 下载时可声明 `acquire.idsWithoutLookup: true`。

## 声明参数

在同一个来源条目中填入两个可选的文件路径。`settings` 对应采集参数，`acquireSettings` 对应下载参数。两份文件均使用 JSON Schema 2020-12，根类型为 `object`，打包时列入 `files`。以下是一个下载参数文件。

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "zoom": { "type": "integer", "title": "分辨率等级", "enum": [2, 3, 4], "default": 3 },
    "tileRetries": { "type": "integer", "title": "插件请求次数", "minimum": 1, "maximum": 5, "default": 2 }
  }
}
```

界面为枚举、布尔值、数字和字符串生成控件，数组及嵌套对象可以通过 JSON 编辑。使用字符串填写 `title` 和 `description`。主程序在估算、采集和生成下载计划前检查对应参数并填入默认值。采集批次保留当时使用的参数，下载参数按来源分别保存。

在 `source.discover` 和 `source.estimate` 中读取 `params.settings`。项目下载和按 ID 下载都在 `source.resolve` 中读取 `params.acquireSettings.plugin`。例如，插件请求次数为 `params.acquireSettings.plugin.tileRetries`，主程序的请求次数为 `params.acquireSettings.tileRetries`。下载计划表达式使用 `settings.plugin.zoom`。主程序同时为旧插件保留名称没有冲突的顶层字段。

### 兼容已有项目

沿用插件的 `id`、数据源的 `namespace` 和已有参数类型。新增参数时提供默认值，使原来的下载配置可以继续使用。旧版主程序只提供顶层字段时，下载计划可以使用 `coalesce(settings.plugin.zoom, settings.zoom, 3)`。在插件内保存凭据时使用专门的凭据接口，采集参数和下载参数会随项目或任务保存。

插件采集的批次会保存插件标识、版本和 SHA-256。通过项目下载时，主程序核对提供下载计划的插件包。独立安装包和内置副本的校验值可能不同，请保留创建项目时使用的安装包。需要支持旧项目时，核对记录格式和下载计划，并在主程序中明确允许兼容的版本和校验值。

Google Street View 的 `zoom` 和 Mapillary 的 `imageSize` 使用已有的分辨率选择框。插件通过 `enum` 声明选项，主程序负责显示本地化文字以及应用用户预设。其他来源的同名参数使用各自的插件表单。

## 选择下载方式

单个文件使用 `single`，瓦片拼接使用 `tiles`，多份文件使用 `multi`。需要插件直接获取内容时，声明 `plugin` 并在计划中返回 `"fetch": { "strategy": "plugin" }`。该方法在主控电脑上执行。仅支持本机执行的来源应设置 `capabilities.acquire.distributable` 为 `false`。

主程序检查已有文件并计算计划变量。需要新文件时，主程序调用 `source.acquire({ plan, record, outputPath })`。通过 `plan.namespace`、`plan.settings.plugin`、`plan.vars` 和 `record` 读取当前来源、参数、变量和记录。单张图片直接写入 `outputPath`，关闭文件后返回 `{ files: [outputPath], metadata: { contentType: "image/jpeg" } }`。可选的 `metadata` 对象可以在后处理中通过 `var.pluginMetadata` 读取。

每次调用可返回 1 至 64 个非空普通文件，均须直接位于分配的临时目录中。文件名不得重复，禁止使用目录链接和文件链接，总大小受任务的 `maxResponseBytes` 限制。用 `verify.contentType` 声明原图类型。单张图片可使用 `existing.rendered` 检查已有文件。多份文件可使用 `existing: "index"` 或省略 `existing`。主程序负责校验、后处理、保存结果及记录失败原因。

详细定义见[插件清单](../../schemas/plugin-manifest-1.json)、[通信协议](../../schemas/ppp-1.json)和[下载计划](../../schemas/fetch-plan-1.json)。

## 验证插件

按仓库 README 安装依赖及子模块后，使用 `node scripts/python-runtime/build.mjs` 准备内置 Python 环境。也可以通过 `PANOONE_PYTHON` 指定已安装项目依赖的解释器。

运行 `npm run test:source-settings` 检查参数表单、预设保存、采集信息和下载计划。测试会启动内置插件进程。需要验证本机文件传输时，按照[本地 JPEG 图片集](../../examples/local-images/README.md)的说明使用自己的图片。
