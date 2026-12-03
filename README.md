# 水利遗产联合踏勘工作台

这是一套供现场调度、路段管理和踏勘团队协作的本地服务。按合成的站点和路段图录安排一次踏勘，管理占位、路段确认、签到通行、现场记录复核和凭单封存。示例地名、角色和时间均为合成数据。

## 启动

使用 Node.js 22.16 或更高的 22 系列及锁定的开发依赖。

- `npm run build` 编译 TypeScript。
- `npm test` 运行路径、权限、阶段变更、并发重试、存档和 HTTP 测试。
- `npm run acceptance` 在独立服务进程上验证临时封闭、重新排程和踏勘凭单封存。
- `PORT=8080 SURVEY_DB=./survey.sqlite npm start` 在本机启动服务。`SURVEY_DB` 省略时使用内存台账，`SURVEY_CATALOG` 可指定图录文件，缺省图录见 `examples/catalog.json`。
- `npm run field -- --help` 查看离线命令。带台账的命令使用同一个 `SURVEY_DB`。凭单可以独立复核。

服务仅监听 `127.0.0.1`。供受信本地操作者使用。业务角色由图录规定，请求头 `X-Survey-Actor` 表示已经由调用端识别的操作者。向远端开放前需要外部身份校验。封存的 SHA-256 用于比较内容完整性。凭单接收方应从可信渠道核对摘要。

## 图录和时间

每条通行段为有向边。图录描述起终站、是否允许等待、路段耗时、同一时刻的人数容量、开放窗口、用途和协助通行要求。引导组持有通行段资质、有确定的可用窗口和总人数上限，含同一引导人的两个组不能在同一时间占用。图录绑定台账，变更图录需新建台账。所有时间字段为同一逻辑时钟的非负整数分钟，区间左闭右开，移动指令的时间不得倒退。业务成功写入时先处理到期，从相同操作者、请求键和内容取得的旧回执不改变时间。调度员也可以通过 `tick` 推进时间和处理到期。

预览接收 `id,party,mode,purpose,from,to,earliest,deadline,milestones`。最晚到达与最早出发最多间隔 360 分钟，顺序经停点最多 8 个。选择先到的方案。到达相同时依次偏好较晚出发、较少路段、路段标识字典序和引导组标识字典序。首段出发可以在允许窗内延后，过程中只在允许等待的站点等待。计划须由同一引导组负责全程，包括途中等待。开放必须完整包含某段通行。到期的暂占和因封闭暂停的计划释放预约；尚未退出的真实人员一直计入现场容量。预览不占位。

## 服务操作

所有变更通过 `POST /commands` 发送 `{operation,actor,key,at,input}`。操作者和键共同限定幂等范围。失败操作不改变时钟、容量、通知或台账。成功的变更与回执在一个 SQLite 事务内提交。

1. 踏勘队用 `hold` 提交 `request,expiresIn`，在到期或出发前获得临时占位。涉及的路段管理人按 `case,revision` 分别 `confirm`，调度员据此 `issue`。需要主备两条路线时用 `holdFork` 提交同一 `request` 加 `branches`（恰好两支，各含 `id,condition,via`），一次获得可兑现的主备占位：共同入口与回程在两支间复用，确认分为许可级（共同路段）和分支级（各自专属角落、引导和时段）。
2. 主备许可在签发前只锁定共同路段，本队人数在同一通行段同一时段只占一次；专属角落、引导人员和时段在 `issue` 后才计入。签发时按每种通知条件模拟各队实际会走的分支：两支不同队伍的雨备若会在同一种通知下争用同一段容量或同一引导人，第二张许可被 `conditional-conflict` 拒绝，并给出情景、路段和涉及队伍。只命中一个分岔的封闭通知只阻断该分支（`blockingClosures`），另一支仍可选择，整单不进入暂停；命中共用路段或全部有效分支才暂停。主备许可不接受整条 `recover`，须撤销重申或在出发时选支。
3. 路段管理人或调度员可以 `announce` 一次临时封闭，材料包含 `id,reach,start,end,reason`。封闭影响仍要经过的路段。未出发方案进入暂停，已占用的现场仍保留出入记录。用 `lift` 和封闭 `id` 解除后，调度员通过 `recover` 和 `case,revision,expiresIn` 重新占位，旧签发凭证仍可查证。有效申请在进入现场前可由相关人员用 `cancel` 撤销。
4. 主备许可在出发前由调度员或分支引导员用 `select` 提交 `case,revision,branch,evidence,reason`（条件分支另附 `notice`）现场选定：`evidence` 为证明条件成立的现场记录指纹，条件分支的 `notice` 必须仍有效且阻断所避开的另一支。选定后未选分支立即 `released`，其时段马上可由调度员安排给新队伍；同一凭证重复提交相反选择返回 `branch-already-chosen`。签到前必须已选定分支，随后 `checkIn`、`enter`、`leave`、`finish` 只沿兑现的一支办理。原许可始终可查明两支承诺、条件依据和最终兑现分支。
5. 引导员凭 `case,revision,digest` 在计划开始分钟 `checkIn`。按路段序号 `leg` 从 0 开始登记 `enter` 和 `leave`。进入需要与计划分钟一致并通过现场容量检查，退出以实际时间记账。封闭影响途中人员时可以登记退出。清空现场后用 `finish` 交接，按 `disposition` 记录正常完成或在实际到达的站点提前结束，提前结束须附 `note`。当错过后续预约时，可以记录实际退出并提前结束。
6. 申请人或引导员可用 `observe` 留下观察，包含 `case,revision,id,post,visit,category,severity,note,refs`。到访序号来自实际通行，紧急观察须提供附件的媒体类型和指纹。管理人通过 `review` 写入 `observation,result,note`。访问过的经停点需有已接受的记录，所有紧急记录须被复核通过。调度员完成现场交接后可 `seal`。凭单的完整或部分结论来自交接结果，普通待跟进记录可继续在凭单列示。
7. 变更产生个人通知，可用 `acknowledge` 提交 `delivery` 编号确认到达。确认通知与同意路线分开。

## 查询

- `GET /catalog` 查看图录，`POST /preview` 查看空位及引导情况。
- `GET /cases` 按申请顺序查看自己可接触的记录。`GET /cases/{id}/history` 和 `GET /inbox` 支持 `after,limit` 游标。
- `GET /cases/{id}/packet` 查看适用路段的现场材料。路段管理人只在材料包看到本人路段。
- `GET /reaches/{id}/occupancy?start=20&end=40` 区分预约、实际占用和剩余量。
- `GET /readiness?start=18&end=45&alternatives=true` 按现场风险排列，并可预览暂停计划的替代路线。
- `GET /notices`、`GET /shift`、`GET /reconcile` 使用 `start,end` 查询封闭、交班及现场差异。
- `GET /cases/{id}/dossier` 读取观察与复核，`GET /cases/{id}/closeout` 由申请团队或调度员导出完整封存凭单。
- `npm run field -- verify <closeout.json>` 检查材料与签发摘要是否一致。
