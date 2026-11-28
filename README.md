# `@company/autosar-mcp`

Chrome DevTools MCP 风格的 **AUTOSAR ECUC 配置 MCP Server**（TypeScript / Node.js），面向公司内网 npm 分发，为 Agent 提供**确定性、可审计、Schema 与规则双重兜底**的 AUTOSAR 工程读写能力。

原生支持：
- `ecuc-project v1`（`project.json`）、`ecuc-schema v1`、`ecuc-instances v1`、`ecuc-edits v1`（`edits/*.json`）
- `*_confrules.arxml` 主键自动提取（`<SYMBOLIC-NAME-VALUE>true</SYMBOLIC-NAME-VALUE>`）
- 原生 `.chk` / `.ext` 校验规则静态索引与实时查阅
- 多层规则包继承（`rulePacks`）与 SQL 断言规则（`aqlRules`）
- 写回（`--writeback-cmd`）→ 重解析（`--parse-cmd`）→ 保持 `uid` 刷新 Tree（`reparse`/`reload`/`--watch`）完整闭环

---

## 一、核心架构与特性

1. **对标 Chrome DevTools MCP 的 A11y Tree 语义快照（`get_tree_snapshot`）**
   - **默认紧凑态（`verbose=false`）+ 详尽态（`verbose=true`）**：按信息量排序参数（报错项 > 关键 ID/周期/端口 > 非默认定制值 > 必填项），自动折叠与 Schema 默认值一致的冗余参数（`+N default params`），大幅降低 Token；开启 `verbose=true` 则展开全量参数（标注 `[default]`）、完整 `@path` 与来源 `@file`。
   - **内联诊断直显**：异常容器直接展开 `! error [CODE]: ...`（折叠态附 `invalid="..."`），Agent 一次快照即可定位缺项，无需二次查表。
   - **精确优先多类型过滤 & 大快照落盘**：`defFilter` 精确定义名优先匹配且支持逗号分隔多类型（如 `DcmDspDid,DcmDspData`）；大模块支持 `filePath` 落盘导出，仅返回摘要避免撑爆上下文。
   - **标准 MCP `ToolAnnotations`、`includeSnapshot` 与 `--slim`**：全量工具标注 `readOnlyHint`/`destructiveHint`；7 个写工具支持 `includeSnapshot: false` 供并行批量改写省 Token；`--slim` 模式仅暴露 10 个核心工具。
2. **类 SQL 读写 DSL（`query_aql` & `exec_aql`）**
   - `query_aql`：只读查询，同时兼容图导航 `JOIN d.RefName t` 与标准 SQL `INNER/LEFT JOIN TargetDef t ON d.RefName = t.path`；支持 `SELECT [DISTINCT]`、`WHERE`（hex↔dec 等价、`+`/`-`/`*`/`/`/`%` 算术表达式、`BETWEEN`、`IN`、`LIKE`、`CONTAINS`、`IS [NOT] NULL`、`HAS_BROKEN_REF`、`IS_SPLIT`、`IN_FILE`、`HAS_CHILD`、`HEX`、`MOD`）、`GROUP BY ... HAVING ...`、`COUNT/SUM/AVG/MIN/MAX`、`ORDER BY`（支持别名）、`LIMIT/OFFSET`。
   - `exec_aql`：多语句**单事务原子脚本**，支持 `$var = FIND / CREATE / CLONE / UPDATE / RENAME / DELETE [SAFE|DETACH]`、`NEXT_FREE(Def, Field)` 自动分配唯一 ID、`IN [FORCE|STRICT|SPLIT] FILE '...'` 与 `dryRun: true` 预览；引用字段同时支持 `->` 与 SQL 习惯的 `=`（按 Schema 自动识别容错）；任意一步失败整段自动回滚并报精确 `line:col`。
3. **多文件 / 拆分容器（Split Container）写入路由（`FileRouter`）**
   - 自动避开受保护/生成文件（`*_Prot_*`、`*_gen_*`）；按 **引用亲和力（Feature-Slice，如 CAN-FD / UDS / OBD 切片）+ 同类兄弟多数** 自动选目标文件。
   - 跨切片显式写入（如往仅有 `DcmDsl` 的文件里写 `DcmDsp` 子项）：`IN STRICT FILE` 直接拦截报错；普通 `IN FILE` 自动计算缺失祖先骨架 `ancestorsToMaterialize` 并同步更新 `occurrences`。
4. **SQL 风格 `PRIMARY KEY` / `UNIQUE` 强约束与冲突检测**
   - 自动扫描 `*_confrules.arxml` 的 `<SYMBOLIC-NAME-VALUE>true</SYMBOLIC-NAME-VALUE>` 主键 + 规则包内置 `.chk` 业务唯一键（单字段、组合键、`@Ref` 1:1 唯一引用、跨容器 `SHORT-NAME` 互斥）。
   - 写操作触犯唯一约束立刻回滚，指出冲突对象 `uid`、规则来源，并给出建议的下一个空闲值。
5. **企业级规则扩展体系（零改引擎代码）**
   - **多层规则包（`--rule-packs`）**：`通用包 → 领域包（diag/can/eth/mem/sec/sys）→ 平台/OEM 包 → 项目覆盖包`，后层可按 `id` 覆盖 `severity` 或 `enabled: false` 豁免。
   - **AQL 断言规则（`aqlRules[].violationQuery`）**：任何查违规行的 `SELECT` 语句即是一条可执行规则。
   - **`.chk` / `.ext` 原文查阅（`lookup_chk_rules`）**：无需翻译上万行 Xtend，Agent 按容器名实时查厂商原始校验规则及 1 跳 `.ext` 辅助函数。
6. **AUTOSAR 4.x XSD 合规 `xmlMeta` 与保格式增量 ARXML 回写器（`arxmlSpec.ts` & `arxmlPatcher.ts`）**
   - 每条 `SemanticOp` 与 `WritePlan.ancestorsToMaterialize` 自动附带由 `schema.json` 推导的精确 `xmlMeta`（`boolean` → `<ECUC-NUMERICAL-PARAM-VALUE>` + `DEST="ECUC-BOOLEAN-PARAM-DEF"`、`choice` → `DEST="ECUC-CHOICE-CONTAINER-DEF"`、`foreign-reference` → `VALUE-REF DEST="${destType}"`）。
   - 开启 `--patch-arxml`（或 `--arxml-out-root`）后，按原文件原生缩进风格（1-space/2-space/tab）对目标容器做**字节区间级增量修补**，99% 未改动内容一字节不动（极简 Git Diff），写盘前强制通过 `verifyArxmlCompliance` 顺序校验；支持 `commit_or_rollback(action="preview_arxml")` 预演。
7. **工程知识图谱（`kg.json`）+ ECUC ↔ C 源码符号桥接 + 变更爆炸半径分析**
   - 自动加载同目录 `kg.json`（或 `--kg`）：`trace_chain` 直接消费 `junctionTypes`/`sharedTypes`，`get_schema` 展示项目历史命名模板与条件共现规律（`kgPatterns`）。
   - 自动索引 `--project-root` 下的 `.c`/`.h`（兼容 AUTOSAR `FUNC(ret, memclass)` 宏）：`get_node` 直显回调函数文件与行号，`validate` 自动检查 `MISSING_C_SYMBOL` 并给出 `FUNC(...)` 原型模板。
   - `commit_or_rollback(action="diff")` 自动附带 **Blast Radius 爆炸半径报告**（风险定级、触碰共享节点告警、跨模块 1~2 跳上游影响方、受影响 C 回调与受保护文件列表）。
8. **跨车型对比移植（`--ref-project`）与标准化 MCP `Prompts`**
   - 挂载参考工程 `--ref-project <other/project.json>` 后自动解锁 `compare_or_migrate_variant` 工具（`action="diff"` 对比车型差异；`action="export_aql"` 将指定功能切片连同同模块伴生对象一键导出为可审计的 `exec_aql` 迁移脚本）。
   - 内置 5 个参数化 MCP `Prompts`：`add-uds-did`、`add-uds-routine`、`add-cannm-channel`、`add-can-pdu-chain`、`audit-broken-refs`。

---

## 二、MCP 工具清单（极简正交 12 个；`--slim` 模式下 8 个）

为避免 Tool Schema 膨胀与 Agent 路由犹豫，冗余的细粒度接口（`set_param`/`set_ref`/`create_container`/`clone_subgraph`/`rename_node`/`delete_node`/`search_nodes`/`get_references`）已收敛至统一引擎 **`query_aql` + `exec_aql`**，并保留 **`update_node`** 承担高频单节点结构化改参（类似 Chrome DevTools MCP 的“脚本引擎 + 极少结构化高频工具”范式）：

| 分类 | 工具名 | `--slim` | 说明 |
|---|---|:---:|---|
| **感知（Read）** | `list_modules` | - | 列出所有根模块、容器/参数/引用统计与待提交修改数 |
| | `get_tree_snapshot` | ✓ | 仿 A11y Tree 语义快照（`verbose` 紧凑/详尽、`defFilter` 精确多类型、内联报错、`filePath` 落盘） |
| | `get_node` | ✓ | 单节点全量参数（含 hex 展示）、正反引用（`refsOut`/`refsIn`）、`missingRequired`、策略与诊断 |
| | `get_schema` | ✓ | 容器/模块 ParamDef 定义、`uniqueConstraints`、`disabledBySchema (0..0)` 与 `edits` 策略 |
| **图谱与规则（Read）** | `trace_chain` | - | 跨模块链路追踪（穿透 `EcuC Pdu` 连接点，在高入度共享 Hub 处截断防爆炸） |
| | `inspect_file_layout` | - | 查看拆分 ARXML 文件分布、保护文件状态，并可预演 `WritePlan` 与缺失祖先骨架 |
| | `lookup_chk_rules` | - | 按容器 `context`/关键词检索厂商原生 `.chk` 校验规则及 1 跳 `.ext` 辅助函数 |
| **统一读写引擎** | `query_aql` | ✓ | 统一只读类 SQL 查询引擎（`SELECT/JOIN/WHERE/GROUP BY/ORDER BY/LIMIT/COUNT/MIN/MAX`） |
| | `update_node` | ✓ | 单节点结构化原子编辑（支持单值/多值参数及引用 `replace`/`add`/`remove`、`includeSnapshot`） |
| | `exec_aql` | ✓ | 统一原子事务 DML 引擎（`FIND/CREATE/CLONE/UPDATE/RENAME/DELETE [SAFE\|DETACH]` + `$var` + `NEXT_FREE` + `dryRun`） |
| **校验与事务** | `validate` | ✓ | 运行 Schema + `edits` 策略 + `UNIQUE` 主键 + `aqlRules` + 跨模块联动规则 |
| | `commit_or_rollback` | ✓ | `diff` / `undo` / `rollback` / `reload`（保留 `uid`）/ `reparse`（重跑解析器刷新 Tree）/ `commit` |

另提供 MCP Resource：`autosar://project/summary`（工程摘要、`diskOutOfSync` 状态、激活规则统计）。

---

## 三、AQL 语法速查

### 1. 查询（`query_aql`）
```sql
-- 跨引用 JOIN + 十六进制区间过滤
SELECT d.uid, d.name, HEX(d.DcmDspDidIdentifier) AS did, d.file, info.name AS infoName
FROM DcmDspDid d
JOIN d.DcmDspDidInfoRef info
WHERE d.DcmDspDidIdentifier BETWEEN 0xF100 AND 0xF1FF
ORDER BY d.DcmDspDidIdentifier ASC
LIMIT 20;

-- 按模块或文件聚合统计
SELECT n.module, COUNT(*) AS cnt FROM * n GROUP BY n.module ORDER BY cnt DESC LIMIT 10;
SELECT d.file, COUNT(*) AS cnt FROM DcmDspDid d GROUP BY d.file;

-- 查所有断链节点
SELECT n.uid, n.module, n.name FROM * n WHERE HAS_BROKEN_REF(n) LIMIT 20;
```

### 2. 原子事务脚本（`exec_aql`）
```sql
$dsp  = FIND DcmDsp;
$info = CLONE DcmDspDidInfo_Write AS DcmDspDidInfo_F18D;
$data = CLONE DcmDspData_F190 AS DcmDspData_F18D
  SET DcmDspDataSize = 64,
      DcmDspDataWriteFnc = 'Dcm_DidServices_F18D_WriteData';

$did = CREATE DcmDspDid DcmDspDid_F18D UNDER $dsp WITH DEFAULTS
  SET DcmDspDidIdentifier = NEXT_FREE(DcmDspDid, DcmDspDidIdentifier),
      DcmDspDidInfoRef -> $info;

CREATE DcmDspDidSignal DcmDspDidSignal_0 UNDER $did
  SET DcmDspDidDataPos = 0,
      DcmDspDidDataRef -> $data;

-- 显式指定目标文件（IN FILE 允许跨切片物化祖先骨架；IN STRICT FILE 禁止跨切片；IN FORCE FILE 允许写保护文件）
CREATE DcmDslBuffer DcmDslBuffer_Demo UNDER $dsl
  IN STRICT FILE 'config/dcm_ecucvalues.arxml'
  SET DcmDslBufferSize = 256;
```

---

## 四、快速开始与 CLI 参数

```bash
npm install
npm run build
npm test
```

### 常用 CLI 参数
| 参数 | 说明 |
|---|---|
| `--project <project.json>` | 加载 `ecuc-project v1` 清单（自动读取 `schema`、`instances` 和 `edits[]`） |
| `--project-root <dir>` | AUTOSAR 工程源码根目录（自动提取 `confrules.arxml` 主键，索引 `.chk`/`.ext` 与 `.c`/`.h` 回调符号） |
| `--kg <kg.json>` | 工程知识图谱（`--project` 同目录有 `kg.json` 时自动加载） |
| `--patch-arxml` | `commit` 时启用内置保格式增量 ARXML 回写器（默认作用于 `--project-root`） |
| `--arxml-out-root <dir>` | 指定保格式 ARXML 增量回写输出目录（覆盖 `--project-root`） |
| `--ref-project <file>` | 挂载只读参考车型 `project.json`，启用 `compare_or_migrate_variant` 跨车型对比与 AQL 切片导出 |
| `--no-code-index` | 跳过 `--project-root` 下 `.c`/`.h` C 符号索引 |
| `--rule-packs <f1,f2,...>` | 逗号分隔的多层规则包 JSON（后者按 `id` 覆盖前者） |
| `--output <file>` | 将 `commit` 写入独立文件（避免直接覆盖源 `instances.json`） |
| `--writeback-cmd <cmd>` | `commit` 时执行的 JSON→ARXML 回写命令（通过 `AUTOSAR_INSTANCES_FILE`/`AUTOSAR_OPS_FILE` 传参） |
| `--parse-cmd <cmd>` | `reparse` 或 `--reparse-after-commit` 时执行的 ARXML→JSON 解析命令 |
| `--reparse-after-commit` | `commit` 后自动重跑 `--parse-cmd` 并保持 `uid` 刷新内存 Tree |
| `--watch` | 监听磁盘 JSON 外部变更（无草稿自动重载；有草稿标 `[!DISK_CHANGED]` 防覆盖） |
| `--slim` | 精简模式（对标 Chrome DevTools MCP `--slim`，仅暴露 8 个核心工具） |
| `--readonly` | 只读模式（禁止 `commit` 落盘） |

### 接入 Agent 客户端（Antigravity `~/.gemini/config/mcp_config.json` / Cursor / Claude Code）

本地调试接入示例：
```json
{
  "mcpServers": {
    "autosar-mcp": {
      "command": "node",
      "args": [
        "/path/to/autosar-mcp/dist/cli.js",
        "--project", "/path/to/your-ecu/project.json",
        "--project-root", "/path/to/your-ecu-src",
        "--rule-packs", "/path/to/autosar-mcp/rules/default-rules.json",
        "--output", "/path/to/autosar-mcp/instances.draft.json",
        "--watch"
      ]
    }
  }
}
```

公司内网 npm 发布与 `npx` 接入示例：
```bash
npm publish --registry=http://npm.intranet.local
```
```json
{
  "mcpServers": {
    "autosar": {
      "command": "npx",
      "args": [
        "-y",
        "--registry=http://npm.intranet.local",
        "@company/autosar-mcp",
        "--project", "./project.json",
        "--project-root", "./ecu_src",
        "--reparse-after-commit",
        "--watch"
      ]
    }
  }
}
```

---

## 五、配套领域 Skill 与测试套件

- **领域开发手册（Skills）**：
  - [skills/uds-service-config/SKILL.md](skills/uds-service-config/SKILL.md)：UDS 诊断服务（0x22/0x2E/0x31）标准配置 SOP
  - [skills/cannm-dev/SKILL.md](skills/cannm-dev/SKILL.md)：CanNm 通道与 ComM/CanIf/CanSM 联动开发 SOP
- **自动化测试（`npm test` 自包含合成 AUTOSAR R4.x 测试套件，零外部私有工程依赖）**：
  - `src/test/synthetic-fixture.ts`：构建标准 AUTOSAR 4.2.2 合成工程夹具（多模块 Schema/Instances、拆分 ARXML、`.chk`/`.ext` 规则、C 回调源码、`kg.json` 与 `edits` 策略）
  - `src/test/autosar-mcp.test.ts`：覆盖 12 个正交工具与 8 工具 `--slim` 模式、A11y Tree 紧凑/详尽快照、标准 SQL 语法（`JOIN ... ON` / `HAVING` / 算术 / `=` 容错）、原子 `exec_aql`、多文件路由、`PRIMARY KEY`/`UNIQUE`、`.chk`/`.ext` 查阅、`aqlRules`、分层规则包、保格式 ARXML 增量回写、`kg.json`、C 符号检查、爆炸半径、跨车型迁移、MCP `Prompts` 与真实 stdio 启动
