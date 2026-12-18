# 作业逐人打分 API

需要 Mass Assignment Manager 0.3.6+ 的 `org.school.mam.guard.scoring` PowerQuery。两个精确路径使用与作业 `/apply` 相同的学校级 license（`Authorization: Bearer <license>`）与 Origin 校验，直连部署需配置 `ALLOWED_ORIGINS`/`ALLOWED_HOSTS`；响应等待时间至少 90 秒。以 `scopes["学校号:YearID"].scoring` 单独授权，缺省或 `false` 时两个接口均返回 `403`。

## 预览

`POST /v1/powerschool/assignments/scores/preview`

```json
{"school":"20","year":"36","assignmentSectionId":"91"}
```

`assignmentSectionId` 是作业与班级关联的 ID，不是主作业 ID，也不是 Section DCID。响应包含 `requestId`、`maxPoints`、`students: [{studentDcid, hasScore}]`。名单只取当前有效且被分配该作业的学生。不返回姓名或现有分数。没有可验证名单、名单不完整、超过 500 人或非 `POINTS` 分制时拒绝操作。

## 提交

`POST /v1/powerschool/assignments/scores/apply`

```json
{"school":"20","year":"36","assignmentSectionId":"91","scores":[{"studentDcid":"101","points":3},{"studentDcid":"102","points":8.5}]}
```

单次提交 1–25 人。接受 0 至 `maxPoints` 之间的数字分；不接受字母等级或额外加分。提交时重新核对完整名单和分值，拒绝重复学生、名单外学生和超上限的分值，未提交的学生不打分。已有评分行（含仅状态记录）会跳过。服务器使用教师 `users_dcid` 调用官方 `PUT /ws/xte/score`（`assignment_scores` 数组，`actualscorekind` 使用小写）逐条写入新成绩，不传既有评分主键，不触发标准分推送。

响应包含 `requestId`、`complete`、`results: [{studentDcid, status, upstreamStatus?}]`。逐人结果可为 `written`、`skipped`、`failed`、`unconfirmed`、`not_attempted`。部分成功仍返回结果清单；检查 `complete`，不要仅检查 HTTP `200`。第一个上游失败后停止，已成功的记录不会回滚。单批限时约 60 秒；超时或断线先在 SIS 对账，不自动重试。打分 API 不会随作业创建自动运行，也不改变已有发布或总评设置。

## 启用前验收

先保持 `scoring:false`。在隔离环境检查新字段授权与 PowerQuery，使用专用测试学生、未发布且不计入总评的临时作业验证分数、既有状态和 PowerTeacher Pro 回读，再核实并发下的创建行为。PowerQuery 和 XTE 写入不是同一事务；本地锁无法阻止其他客户端录分。如果不能验证不会覆盖已有成绩，不要启用真实打分。不要在写入后用批量作业删除接口清理评分作业，原删除保护仍生效。
