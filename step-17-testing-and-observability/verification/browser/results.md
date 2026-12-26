# Browser check: what each widget showed

- **When and where:** 2026-12-26, claude.ai in the Claude app's browser pane, model Opus 5.6 (Medium), against the deployed `learn-mcp-step-17`.
- **Who did what:** I signed in and typed the questions. Claude read the pages, scrolled, took the screenshots and compared them with `../oracle.md`, because the app doesn't let it click or type on claude.ai.
- **Screenshots:** cropped to the chat, so they don't show my account or my other chats.

## Results

| Case | Asked as | Widget | What it showed | Oracle | Result |
| --- | --- | --- | --- | --- | --- |
| [1. October sales](case-01-northwind.png) | Northwind | Sales chart | Revenue 196,560.00 | 196560.00 | match |
| [2. June and July sales](case-02-northwind.png) | Northwind | Sales chart | Revenue 421,240.00 for both months, and two bars with no amounts | 195040.00 and 226200.00 | **gap 1** |
| [3. Top 3 customers](case-03-riverside.png) | Riverside | Sales chart | Karachi Foods 473,830.00; Sialkot Super Store 422,310.00; Lahore Mart 352,060.00 | the same three, in this order | match |
| [4. Top 5 products](case-04-northwind.png) | Northwind | Sales chart | Sunflower Oil 5L 165,880.00; Canola Oil 5L 112,530.00; Sella Rice 10kg 91,520.00; Basmati Rice 5kg 83,640.00; Black Tea 950g 79,200.00 | the same five, in this order | match |
| [5. Orders on 31 August](case-05-riverside.png) | Riverside | Orders table | 1 matching order: SO-1106, Aug 31, 2026, 3,150.00 | SO-1106 = 3150.00 | match |
| [6. Orders in July](case-06-northwind-new-chat.png) | Northwind | None | Text only: 12 orders | 12 | text matches, **gap 2** |
| [7. November 2025](case-07-northwind.png) | Northwind | Orders table | 0 matching orders, revenue 0.00 | 0 and 0.00 | match |
| [8. Margalla Grocers](case-08-riverside.png) | Riverside | Orders table | 20 matching orders, revenue 242,570.00 | 242570.00 | match |
| [9. Average order value](case-09-riverside.png) | Riverside | None | Text only: 16,909.71 | 16909.71 | text matches, **gap 2** |

Case 10 (the policy search, which has no widget) and case 11 (the expected failure) were not asked here.

**The company.** For Northwind, `list_my_companies` was called separately on the same connector after the first five questions. For Riverside, I asked in a chat before the questions ([company-riverside.png](company-riverside.png)), and it was called separately again after them.

## Mismatches

No widget and no answer showed a wrong figure. Two things fell short:

1. **Case 2: the month chart prints no amount for each month.** The total equals the oracle's two months added up, and Claude's text gave both amounts correctly. But on the widget they are only in a hover tooltip and in a table for screen readers (`widgets/sales-chart/SalesChart.tsx`). Hovering over the bars showed no tooltip in the screenshots, and a phone has no hover. The product and customer charts print every amount.
2. **Cases 6 and 9 showed no widget to check.** In both, Claude used `answer_business_question`, which has none.

## How the questions were asked

- **Cases 1, 2, 4, 6 and 7** were asked in one chat. There Claude answered case 6 without calling a tool ([case-06-northwind.png](case-06-northwind.png)), from July's 12 orders in case 2. I asked it again in a new chat, still as Northwind, and it called the tool and said 12. The table above uses that second answer.
- **Cases 3, 5, 8 and 9** were asked in one chat, in that order. I had meant to use a new chat for each. Every one made its own Stockroom call, so none was answered from an earlier result.

## Console

- **No error was traced to a Stockroom widget.** The calls to the Stockroom connector that the browser still had on record all returned 200.
- The console listed failed loads (404, 405, 429 and closed connections) without their addresses. The ones that could be matched to a request were claude.ai's own pages and another connector. The rest could not be traced, because the browser had already dropped the older requests.
