# Command Panel — Product Spec

## 1. 產品定位

**一句話**：給訂閱多個 AI 服務的 power user 用的瀏覽器 Command Center。在一處下指令，編排多個 AI tab 自動進行多輪討論並產生整合答案。

**目標使用者**：
- 同時訂閱 2+ AI（ChatGPT Plus、Claude Pro、Gemini Advanced 等）
- 想要對重要問題拿到「多家 AI 經過交叉討論後」的共識答案，不只是各自原生回答
- 受夠手動 copy/paste 在多個 tab 間搬運訊息

**差異化**：不在 LLM 智能本身，在 **orchestration plumbing**：
- 直覺：每個 Topic 是一條對話 thread，行為與 ChatGPT 左欄一致
- 不出錯：自動重試、脫鉤偵測、SW 持久化
- 可查歷史：所有 Topic 持久存到 `chrome.storage.local`，可翻閱

---

## 2. 核心概念

### Topic（主題）
一條長期累積的討論 thread。

- 有標題（首輪 prompt 自動生成、可改）
- 創建那刻**綁定**目前偵測到的 AI tabs 為其 AI sessions
- 一個 Topic 可以累積多個 Turn，跨日跨週都行
- 持久化，關閉重開仍在
- Side Panel 有 Topic 列表（依最後更新時間排序）

### Turn（一輪）
Topic 內的一次完整互動：

- 使用者的 prompt
- 各 AI worker 的回答（每個 AI 一個 reply object：status / text / error）
- Moderator 的整合輸出（深度討論模式才有）

### AI Session
Topic 與一個 AI tab 的綁定關係：

- alias（@chatgpt、@claude-2 等）
- provider（chatgpt / claude / gemini）
- tabId
- conversationUrl（首輪結束後抓到的 URL，做脫鉤偵測用）
- role（'worker' 或 'moderator'）

---

## 3. 互動模式

### Mode 1：Deep Discussion（v1 優先）

自動多輪 agentic 討論：

1. 使用者輸入問題 → 並行送給所有 worker AI tabs
2. 並行讀回每個 worker 的回答
3. SW 把三份回答打包送給 Moderator tab，請它輸出結構化分析（共識 / 分歧 / 對每個 worker 的追問）
4. 若 Moderator 回 `CONTINUE` → 把對應追問送給每個 worker → 回到 step 2
5. 若 Moderator 回 `DONE` → 輸出最終整合答案，Topic 此 Turn 結束

**硬限制**：
- 最多 3 輪（可調）
- 單步 180 秒 timeout
- Stop 按鈕隨時可中止

### Mode 2：Batch Generation（v2 之後）

同一個 prompt 自動對單一 AI 重複 N 次（例：Gemini 畫 10 張圖）。**v1 不做。**

---

## 4. Moderator 協議

### Moderator 是誰
- **預設**：偵測到的 AI tabs 中，第一個 `@claude` 系列（指令遵循最穩）
- **可改**：使用者在設定裡指定（`@auto` / `@chatgpt` / `@claude` / `@gemini`）
- Moderator tab 視為**獨立角色**，不參與辯論。建議使用者另開一個專屬 Claude tab 當 Moderator（避免跟 worker 角色混在同一 tab）

### System prompt（首輪送給 Moderator chat）

```
You are a discussion moderator. I will paste responses from multiple AI assistants on the same question. Identify consensus and real (not surface) disagreements, then either propose tailored follow-up questions for each AI or call the discussion done.

Reply ONLY with these XML tags, no other prose:

<consensus>...點列形式...</consensus>
<disagreement>...點列形式；無實質分歧寫"無"...</disagreement>
<followup target="@alias">追問內容</followup>
<followup target="@alias">追問內容</followup>
<status>CONTINUE</status>

When the discussion has converged (or reached the final round), output instead:

<status>DONE</status>
<final>...完整整合答案...</final>
```

### 每輪 user message 給 Moderator 的格式

```
[ROUND N]

ORIGINAL QUESTION:
<原始問題>

RESPONSES:
@chatgpt: <最新回答>
@claude:  <最新回答>
@gemini:  <最新回答>

如果回答不完整（標 [error]），請忽略該家。
```

### SW 解析
- 用 regex 切出五個 tag
- `<status>DONE</status>` → 抓 `<final>` 內容當最終答案，Turn 結束
- `<status>CONTINUE</status>` → 抓所有 `<followup>` tag，按 target 派工

---

## 5. 失敗模式處理

| 失敗 | 行為 |
|---|---|
| 某個 worker 寫一半 timeout | 標該 AI 此輪 error，Moderator 收到剩餘的繼續分析 |
| Moderator 自己 timeout | 暫停 Topic，顯示錯誤，使用者按「重試 Moderator」可再跑 |
| Moderator 沒吐合法 XML | 重試一次（送一次 reminder prompt）；再失敗 → 暫停 Topic |
| AI tab 被使用者關掉 | 該 AI session 標 broken，使用者在 panel 看到通知，可重新綁定一個新 tab |
| 使用者中途自己在 AI tab 開新對話 | 比對 conversationUrl，標 broken + warning。提供「Resume」按鈕導航回原對話 |
| 服務 worker 被 Chrome 殺 | 從 storage 讀進度，下次任何事件醒來繼續（所有狀態都在 storage） |

---

## 6. 架構

### 三層

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Side Panel  │     │ Service      │     │ Content      │
│  (panel.*)   │◄───►│ Worker       │◄───►│ Scripts      │
│              │     │ (background) │     │ (content-*)  │
│  純 view +   │     │ Orchestrator │     │ DOM driver   │
│  input       │     │ + persistence│     │              │
└──────────────┘     └──────────────┘     └──────────────┘
                            │
                            ▼
                    ┌──────────────┐
                    │   storage    │
                    │ chrome.local │
                    │              │
                    │ topics +     │
                    │ settings     │
                    └──────────────┘
```

### 責任劃分

**Side Panel (panel.js / panel.html)**
- 渲染 Topic list、Active Topic view、輸入框
- 收 user input → 送 message 給 SW
- 監聽 SW 廣播的 `topic_event` 重繪
- 不存任何狀態，全部從 storage 讀

**Service Worker (background.js)**
- Tab registry（哪些 tab 是 AI tab、什麼 provider）
- Flow orchestrator：執行 deep discussion loop
- 持久化所有狀態到 storage
- 透過 `chrome.alarms` 在跑長任務時保持 alive
- 廣播 `topic_event` 給 panel

**Content Scripts (content-{provider}.js)**
- `send_prompt(text)` — 注入 prompt + 送出
- `read_latest()` — 讀最後一則 assistant message + 是否 streaming
- `ping()` — 健康檢查
- `get_conversation_url()` — 抓當前對話的 URL（v1 簡單實作：`location.href`）
- 未來：`new_chat()` for Mode 2

### Storage Schema

```
chrome.storage.local["commandPanel.v2"] = {
  topics: {
    [topicId]: {
      id, title, createdAt, updatedAt,
      status: 'active' | 'archived',
      mode: 'deep_discussion',
      aiSessions: {
        [alias]: {
          provider, tabId,
          conversationUrl, role: 'worker' | 'moderator'
        }
      },
      turns: [{
        index, createdAt, finishedAt,
        prompt,
        rounds: [{                           // 一個 turn 內的多個 round
          index,
          worker_replies: {
            [alias]: { status, text, error, lastUpdatedAt }
          },
          moderator_output: {
            status: 'pending' | 'done' | 'error',
            raw: string,                     // moderator 原始回答
            consensus: string,
            disagreement: string,
            followups: { [alias]: string },
            final: string | null,            // 只有 DONE 時有值
            error: string | null
          }
        }],
        finalAnswer: string | null            // = 最後一個 round 的 moderator.final
      }]
    }
  },
  activeTopicId: string | null,
  settings: {
    moderatorTarget: '@auto',
    maxRoundsPerTurn: 3,
    stepTimeoutMs: 180000,
    maxStoredTopics: 200
  }
}
```

---

## 7. UI

```
┌─────────────────────────────────────┐
│ Command Panel        [+ New] [⋯]    │  Header
├──────────────────────────────────────┤
│ TOPICS                               │  Topic list section
│ ▶ 初創公司應該先做產品還是…  Active   │  (collapsible / toggle)
│   PostgreSQL 跟 MySQL…              │
│   Pricing strategy review            │
├──────────────────────────────────────┤
│ Topic: 初創公司應該先做產品…         │  Active topic header
│ Workers: @chatgpt @claude            │
│ Moderator: @claude-2                 │
├──────────────────────────────────────┤
│ Turn 1                               │  Turn block
│ Q: 初創公司應該先做產品還是先找客戶？│
│                                      │
│   Round 1                            │
│   @chatgpt [done]: ……               │
│   @claude  [done]: ……               │
│   Moderator: consensus / disagreement│
│                                      │
│   Round 2                            │
│   ...                                │
│                                      │
│   Final: ...                         │  highlighted
├──────────────────────────────────────┤
│ [textarea]                           │
│ Mode: [Deep Discussion ▼]            │
│ [Send] [Stop]                        │
└──────────────────────────────────────┘
```

側板太窄時，Topic list 收成 dropdown / hamburger。

---

## 8. 設定（v1）

- `moderatorTarget`：`@auto` / `@chatgpt` / `@claude` / `@gemini`，預設 `@auto`
- `maxRoundsPerTurn`：1~5，預設 3
- `stepTimeoutMs`：30s ~ 600s，預設 180s
- `maxStoredTopics`：50 ~ 500，預設 200

---

## 9. 不做（v1）

- 觸碰 AI 瀏覽器的 native AI panel（Arc Max sidebar、Dia 網址列 AI）— 工程不可行
- Topic 搜尋 / 標籤 / 資料夾
- 跨裝置同步
- 不靠 AI tab、改用各家 API key（換業務模式，後續再評）
- Mode 2 批次生成
- 觸發 AI 的特殊功能模式（Deep Research、畫圖、Artifact）

---

## 10. v0.3 Testable Milestone（接下來要做的）

- [ ] Storage v2 schema（topic-based）
- [ ] Topic CRUD + 自動標題
- [ ] SW 化的 orchestrator（pull 出 panel.js 的 dispatch 邏輯）
- [ ] 深度討論 flow：spread → collect → moderate → 迴圈
- [ ] Moderator system prompt + XML tag parser
- [ ] Panel UI 重構：Topic list + Active topic view + Mode selector
- [ ] Stop button 中止當前 turn
- [ ] 脫鉤偵測（v1 簡化：只比對 URL，broken 標警告，不自動 resume）

延後到 v0.4：
- 重試（Moderator 不吐 XML 時）
- Resume 自動導航
- Settings UI
- 匯出 markdown
