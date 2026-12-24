# 本地 JPEG 图片集

这个示例将你选中的 JPEG 原图放进本地插件包。插件按文件名查询图片，使用 `source.acquire` 把原图复制到主控提供的 `outputPath`。整个过程无需网络权限。安装包包含原图，请仅使用有权处理的图片。

在仓库根目录使用 Node.js 24、已安装项目依赖的 Python 和当前源码编译的 `panoon-worker` 运行验证程序。命令最后可以传入多张 JPEG。每个文件名去掉扩展名后是图片 ID，长度为 1 至 96 个字符，可使用英文字母、数字、下划线和短横线。

```powershell
node scripts/tests/check-plugin-acquisition-real.mjs <panoon-worker路径> <Python路径> <JPEG路径>
```

程序在 `.integration/` 的独立目录内打包并安装插件，通过项目和外部 ID 两种入口导出图片，核对文件哈希、重复下载、目录范围和大小限制。程序输出本地安装包路径。也可以将该包安装到桌面端，选择「本地 JPEG 图片集」，每行输入一个图片 ID。

`source.resolve` 根据 `acquireSettings.plugin.checksum` 决定是否在后处理中计算 SHA-256。`source.acquire` 接收 `plan`、`record` 和 `outputPath`。主控将本次参数放在 `plan.settings`，已计算的变量放在 `plan.vars`。插件从包内图片清单按 ID 选择原图。返回的文件须位于主控分配的同一目录中，不能使用符号链接或硬链接。
