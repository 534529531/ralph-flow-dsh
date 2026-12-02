# 领域文档

工程类技能在探索代码库时，如何消费本仓库的领域文档。

## 探索之前先读这些

- 根目录的 **`GLOSSARY.md`**；或
- 根目录的 **`GLOSSARY-MAP.md`**（存在时）：它指向每个上下文各自的 `GLOSSARY.md`，读与当前主题相关的那些。
- **`docs/adr/`**：读涉及你即将改动区域的 ADR。多上下文仓库还要看 `src/<context>/docs/adr/` 里的上下文级决策。

这些文件缺哪个都**静默跳过**：不提示缺失，也不要主动建议先创建。`/domain-modeling` 技能（经由 `/grill-with-docs` 和 `/improve-codebase-architecture` 触达）会在术语或决策真正定下来时才懒创建它们。

## 文件结构

单上下文仓库（大多数仓库）：

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

多上下文仓库（根目录存在 `GLOSSARY-MAP.md`）：

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← 系统级决策
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← 上下文级决策
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

## 使用词汇表的词汇

产出里提到某个领域概念时（issue 标题、重构方案、假设、测试名），用 `GLOSSARY.md` 里定义的术语。不要漂移到词汇表明确标注避免的同义词。

需要用的概念还不在词汇表里，本身就是一个信号：要么你在发明项目不用的说法（再想想），要么确实有缺口（记下来交给 `/domain-modeling`）。

## 标出 ADR 冲突

如果你的产出与某个现有 ADR 相悖，明确写出来，不要悄悄覆盖：

> _与 ADR-0007（event-sourced orders）冲突，但值得重开，因为……_
