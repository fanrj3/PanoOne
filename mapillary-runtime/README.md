# Mapillary 元信息

此模块沿用 `Mapillary_Downloader/src/core/fetch_manager.py` 的 tile → sequence → image 获取流程，由 PanoOn 后台启动。

安装运行依赖：

```powershell
python -m pip install -r mapillary-runtime/requirements.txt
```

开发环境通过 `PANOON_MAPILLARY_PYTHON` 指定 Python 可执行文件。发布环境使用 `PANOON_MAPILLARY_RUNTIME`，或安装包中的内置 CPython（`python-runtime/`，由 `scripts/python-runtime/build.mjs` 构建）运行本目录的 `fetch.py`。

请求通过标准输入传递 JSON，包含 `accessToken`、`bbox`、`outputDir`、`workers`、`timeoutSecs`、`retries` 和可选 `proxyUrl`。标准输出逐行返回 JSON 进度及最终结果路径。

缓存按区域和字段版本隔离。每个 sequence 完成全部分页后保存，最终根据影像坐标裁剪区域并去除重复 ID。PanoOn 负责终止进程、图像下载、结果检查和统一 manifest。

包含 `action` 的请求由 `workspace.py` 处理，支持 `fetch`、`import`、`process`、`inspect`，并通过 `workspaceDir` 指定数据集。处理方案通过 `steps` 数组传入。结果事件使用 `workspace` 字段，包含统计、分页表格、地图点位、处理记录和导出路径。未指定 `action` 时保持区域影像下载的获取流程。

空间处理使用 scikit-learn 的 DBSCAN 和 BallTree，距离使用 WGS84 经纬度对应的球面距离；filelock 控制数据集目录的并发写入。完整使用说明见 [元信息工作流程](../docs/guides/mapillary-metadata.md)。
