# 地下管线复探与分层开挖许可

## 现场口径

tracks 的 boot 与 frame 仅对实际采集段有效。frames 给局部里程到统一演练坐标的平移区间。proofs 的 x、depth 均为可能范围，side 表示探到的边界。works 的 span 与 depth 均为闭区间，permits 中 offline 可到 until，returned 有现场凭据 ID。

测区证据既给测量时刻的可能范围，又保留原始坐标帧。active 中 held 仅证明现场仍持有凭据，start 是现场实开工。permit 的 until 为当时现场允许继续使用的截止；后台新限制不能缩短未知终端已经拿到的截止。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。

## 探测接入与施工放行服务

`tools/local-site.mjs` 仍是设备与现场终端的资料口。`src/` 下的服务在其之上办理施工状态，不控制机械：

    node tools/joint-run.mjs inputs.json          # 联调全流程，逐步输出
    node tools/joint-run.mjs inputs.json --serve  # 常驻项目接口

服务端接口：

| 方法与路径 | 作用 |
| --- | --- |
| `POST /works` | 新工单申请（起始状态 applied） |
| `POST /works/:id/applications` | 项目申请改变深度或移动工区 |
| `GET /works/:id` | 当时的放行依据、现在的深度限制、下一次可开工区 |
| `POST /works/:id/permits` | 申请放行凭据，可要求离线与 acceptLimited |
| `POST /works/:id/commands` | 向现场发 `stop` / `continue` / `recheck` 凭据 |
| `POST /works/:id/handover` | 交给手作班，冻结该段范围 |
| `POST /works/:id/boundaries` | 提交实物开挖边界 |
| `POST /permits/:id/return` | 现场交回凭据（幂等） |
| `POST /restrictions` | 组织方新增更严格范围 |
| `GET /check?span=&depth=` | 在线端按现场位置即时查询 |
| `POST /import` | 分类导入 tracks/proofs/frames/calibrations/… |

### 判定口径

* 一切位置与深度都当可能范围，先按已存误差加宽再判相交。浅层计划与深层计划因此可给出不同结果。
* 只有同时证明管顶与对侧水平外缘的探坑才 `locatesLine`；只证明管顶与一侧的探坑只作局部限制，不得据此宣布整条相邻线。
* 档案线只是报告。重叠走廊中的“最近档案线”永不被自动当成现场实体，而是标为 `shared-archive-corridor` 冲突。
* 限制只封闭与作业体积真正相交的 x 段与深度；其余工区照常开放，`nextOpen` 给出下一次可开的区间。
* 深度为闭区间，默认 `strict`：必须浅于管顶。`allowTouching` 可放宽为含管顶。
* 旧设备轨迹按采集时序号/时刻对应的标定解释。标定后补送的旧班次仍用旧基准；无采集标记时不猜测。

### 凭据与手作

* 放行凭据冻结签发时的依据，后续证据只产生新的评估与停工凭据，不改写历史依据。
* 离线凭据的 `until` 是现场拿到的截止，后台新限制不能缩短它，但在线端立刻可见且该位置不能转交其他班组，直至凭据交回或现场截止已过。
* 手作段的范围冻结。另一段的更正不影响它；施工员仍可 `GET /handovers/:id` 查 `continues` 与是否需要复核。
* `POST /receipt` 只能证明字节送达；真实现场进度仍以设备/终端资料为准。
* 服务只输出施工放行、停工、续挖与深度限制，没有机械控制端点。
