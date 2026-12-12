# 数据库与文档恢复验收

恢复会替换全部资料和配置。仅在隔离的测试账户或临时数据目录中操作。先按[快速开始](../../README.md#快速开始)准备依赖，在仓库根目录运行以下回归测试。故障注入使用测试夹具，避免手工破坏用户数据库。

```bash
npm run verify:toolchain
npx vitest run src/tests/databaseRecovery.scenario.test.ts src/tests/documentMigrationRecovery.test.ts src/tests/legacyPaperRecovery.test.ts src/tests/singleInstanceStartup.test.ts
npx vitest run src/tests/documentBackup.test.ts src/tests/liveWebBackup.test.ts src/tests/backupSettingsValidation.test.ts src/tests/settings.recovery.test.ts src/tests/documentRepair.scenario.test.ts
```

## 验证备份往返

1. 导入 PDF、DOCX 和带本地图片的 Markdown，保存高亮、对话、网页问答及含图摘要。在设置中「导出数据」，默认不勾选明文 API Key。检查 JSON 的 `version` 为 3，文档、资源及 `liveWeb` 记录齐全，网页只保留记录和摘要引用的图片。检查未带出密钥、受管绝对路径、阅读位置、渲染缓存或网页快照。
2. 新增一份文档后选择「从备份恢复」。先取消，再试「先备份当前资料」，两次都应保留新增文档。只有「确认替换并恢复」才提交恢复。成功刷新后新增文档消失，备份中的源文件、图片、会话及高亮可读。失败时保留预览和重试入口。
3. 分别导入测试中的 v1 论文备份、v2 文档备份及 v3 备份，再次导出均为 v3。核对旧 PDF 标识与关联、Markdown 图片归属和网页历史。旧网页快照转换为实时网页记录，丢弃快照字节。原文缺失时保留元数据，不复用恢复前同 ID 的旧文件。补回原文须通过原生选择框，类型和可信哈希必须匹配。
4. 篡改副本中的来源哈希、资源归属或会话引用，或构造危险 DOCX 与超预算输入。预览只做初步统计，[主进程校验](../../electron/db/backupValidation.ts)必须在替换前拒绝无效备份。检查原记录和文件仍一致。总预算为 1 GiB，按结构、文本及指定二进制字段的解码字节计量。

## 验证中断与重试

[文件协调器](../../electron/documentFiles.ts)将源文件及资源作为一个文档目录处理。用户数据目录下的 `papermind.db` 保存业务记录，`documents` 保存受管文件。恢复依据同级 `.document-file-transactions` 内各事务的清单和数据库中的 `paper_file_transactions` 提交标记。文件系统与 SQLite 没有共同的原子提交。

| 故障点 | 重试或重启后的预期 |
| --- | --- |
| 写入新目录或发布清单前失败 | 只清理暂存，原目录和记录未变。 |
| 替换途中或 SQL 提交失败 | 没有提交标记，恢复隔离的原目录，移除已安装但未提交的新目录。Markdown 源文件和图片一起还原。 |
| 删除文档、删除知识库或清空时 SQL 失败 | 删除操作在提交前保留原目录。检查原文与相关行仍在。 |
| 已提交但清理失败 | 有标记时保留新状态并重试删除和清理。清理中断后再运行，已提交的文档不应丢失。 |
| 回滚本身失败 | 保留恢复资料。解除故障后重新启动，或在下一次导出、恢复、清空前重试。不可手删清单、隔离目录或标记。 |

[启动流程](../../electron/main.ts)先取得单实例锁。[数据库初始化](../../electron/db/index.ts)在旧库上先恢复遗留 PDF 文件操作，再按[迁移日志](../../electron/db/documentMigration.ts)恢复或完成文档迁移。仅有的已验证副本必须保留，无法验证时停止迁移。随后恢复当前文档事务，检查未完成的对话、网页问答和网页摘要已标记中断。
