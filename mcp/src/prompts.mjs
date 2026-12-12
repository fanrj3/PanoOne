import { z } from "zod";

export function registerPrompts(server) {
  server.registerPrompt("panoon_scan_area", {
    title: "规划区域扫描",
    description: "检查网络，确认边界与保存位置，再采集区域元信息；可导入原生项目继续处理。",
    argsSchema: z.object({
      regionDescription: z.string(),
      region: z.string().optional(),
      outputDir: z.string().optional(),
    }),
  }, ({ regionDescription, region, outputDir }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          "请使用 PanoOn MCP 扫描街景区域。",
          `区域描述：${regionDescription}`,
          region ? `GeoJSON/polygon：${region}` : "如果用户没有给出坐标，先用 polygon 或 region 参数确认边界。",
          outputDir ? `输出目录：${JSON.stringify(outputDir)}` : "先根据用户已给出的范围和保存位置执行；缺少必要位置时再向用户确认，不自行选择项目或下载目录。",
          "先调用 panoon_status 和 panoon_network_status({check:true,provider:\"google\"})，核对实际 route/source；Clash 全局模式不代表此进程已使用代理。proxyUrl 省略继承配置，null/空串显式直连。",
          "采集流程：panoon_area_scan → panoon_wait(kind=area) 或 panoon_area_status → panoon_area_result。先报告数量，再按用户授权启动下载，不重复盲重试。",
          "需要项目管理时：panoon_project_create({parentDir,name}) → panoon_area_result({jobId,savePath}) 保存完整元信息到项目外的明确文件 → panoon_project_import({workspaceDir,provider:\"google\",inputPaths:[savePath]})。",
          "处理前用 panoon_project_operations({provider:\"google\"}) 获取真实内置操作与参数，再调用 panoon_project_process。用 panoon_project_prepare_download 生成清单，将返回的 download.inputPath/outputDir/provider 传给 panoon_download；图片规格也要保持一致。",
          "不需要项目时可直接 panoon_download({sourceJobId,outputDir})。项目工具操作磁盘上的原生 project.pano/session.json，不激活或切换桌面窗口。",
        ].join("\n"),
      },
    }],
  }));

  server.registerPrompt("panoon_download_area", {
    title: "下载区域结果",
    description: "检查区域结果和网络后，在指定目录下载；需要元信息处理时先准备项目清单。",
    argsSchema: z.object({ areaJobId: z.string(), outputDir: z.string() }),
  }, ({ areaJobId, outputDir }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          "先调用 panoon_status 与 panoon_network_status({check:true,provider:\"google\"})，核对 Google 影像的实际出站路由。proxyUrl 省略继承，null/空串直连；不要把本机回环代理传给远端 Worker。",
          `用 panoon_area_result(${JSON.stringify({ jobId: areaJobId, view: "ids" })}) 确认 PanoID 数量，并核对用户已授权的下载范围、图片规格和输出位置。`,
          `直接下载时调用 panoon_download(${JSON.stringify({ sourceJobId: areaJobId, outputDir })})，并用 panoon_wait({jobId,kind:\"download\"}) 跟踪返回的下载 jobId。`,
          "如需保存和处理研究项目：先保存完整区域元信息到项目外文件，再通过 panoon_project_create/import/operations/process/prepare_download 处理；将 prepare 返回的 download.inputPath/outputDir/provider 与已选图片规格传给 panoon_download。prepare_download 本身不开始下载。",
          "遇到连接或代理错误先记录错误码及网络检查结果，修正路由后再重试；不自动扩大任务或反复提交相同下载。",
          "用户要求继续已有排队任务而没有在线 Worker 时，显式调用 panoon_start_worker({jobId}) 启动本机 Worker，再用 panoon_job_status/panoon_wait 跟踪原任务。此操作继续该主控全部既有队列；不要再次调用 panoon_download 创建重复任务。",
          "用户要求暂停时调用 panoon_pause_job({jobId})；在途图片完成后进入 paused。继续用 panoon_resume_job({jobId})，沿用同一任务和进度，不用取消替代暂停，也不重建任务。",
        ].join("\n"),
      },
    }],
  }));

  server.registerPrompt("panoon_troubleshoot", {
    title: "排查 PanoOn MCP",
    description: "区分安装检查、代理出站、客户端连接与任务故障。",
    argsSchema: z.object({}),
  }, () => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          "先调用 panoon_status，检查 serviceUrl、health、version 与 features；再调用 panoon_network_status({check:true,provider:\"google\"})，Mapillary 问题改用 provider:\"mapillary\"。只探测固定端点，不创建采集/下载任务。",
          "区分配置来源与实际路由：proxyUrl 省略继承 MCP 环境或服务默认值；null/空串显式直连；noProxy/NO_PROXY 可使匹配的目标绕过代理。Clash 全局模式本身不能证明程序走代理。",
          "panoon.exe mcp --check 仅验证安装与协议资源，不测试 Google/Mapillary 出站；安装正常仍需查看 network_status 的端点结果。不要向任意 URL 发起探测。",
          "本地回环控制服务请求始终直连。远端 Worker 不继承本机代理；远程 controller 需要 PANOON_CONTROLLER_ALLOWLIST 与 pairing，Worker 使用其可访问的网络。",
          "用 panoon_jobs、panoon_job_status 或 panoon_area_status 核对已有任务，再根据 panoonError 的 code/retryable 给出恢复步骤；不在排障时自动提交或重跑采集、下载。",
          "项目错误使用 panoon_project_list/open 确认用户指定的原生项目路径；open 可能同步已有中断结果，不激活桌面 GUI。元信息引擎缺失时恢复完整安装包，不临时安装 Python 或手写 session.json。",
        ].join("\n"),
      },
    }],
  }));
}
