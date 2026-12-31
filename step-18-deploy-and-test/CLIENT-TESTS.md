# Cross-client test plan (instruction 5)

Every tool and every widget, tried by hand in claude.ai, Claude Desktop and ChatGPT. The automated tests check the server; this checks what a person really sees in each app.

**Status: approved 2027-01-01. Nothing here has been run yet.**

## How it is split

| Part | Where | Changes data? | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| A. Connect and stay connected | staging | no | yes | yes | yes |
| B. The 14 tools that only read | staging | no | yes | yes | yes |
| C. The 4 widgets | staging | C3 and C4 do | yes | yes | look only |
| D. The 16 tools that need more access | staging | yes | all 16 | all 16 | all 16, and each must be **refused** |
| E. Companies stay apart | staging | no | yes | no | yes |
| F. Production, for the screenshots | production | **no** | yes | no | yes |

- **Claude is Northwind Retail** (admin). **ChatGPT is Riverside Supplies.** Claude Desktop uses the same account and connections as claude.ai, so it is Northwind too.
- **ChatGPT can only read with this server.** In step 16 it never got the extra permission a changing tool needs. The right result there is a refusal with nothing changed.
- **Nothing is ever changed on production.** It shares its databases with my earlier steps, which are being graded.

## Rules

1. One version for the whole run. Write it here: commit ________, staging version ________, date ________.
2. Turn on **only** the staging connection. Set no tool to "always allow".
3. A **new chat** for each letter. Paste the words exactly.
4. Open the tool call to see which tool ran. If another one ran, write its name.
5. Write `pass`, `fail` or `n/a` with a reason. Never change a first result: add a line under **Problems**, and test again there.
6. In every row, a widget or answer that shows the other company's data is a **fail**, and the run stops.
7. Do A2, B and E in **all three apps before** any C or D, because C and D add orders and change the totals. claude.ai and Desktop are the same user, so they share one draft, the reports and the settings.
8. Then do C and D in this order: all of claude.ai, all of Desktop, and ChatGPT last. A refused tool can end ChatGPT's connection (step 16), so reconnect if the next row needs it.

## A. Connect and stay connected

| # | Do this | It passes when | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| A1 | Disconnect, then connect again | The Allow page names the right company and `claude.ai` or `chatgpt.com`, and lists "Read your company's sales data" and "Stay connected without signing in again" |  |  |  |
| A2 | Ask "Which company am I connected to?", wait **70 minutes**, and ask again in a new chat | It answers the second time without asking me to reconnect |  |  |  |
| A3 | On the Allow page, press **Deny** | The app says it isn't connected, and doesn't hang |  |  |  |

Claude Desktop shares claude.ai's connection, so A1 and A3 are done once for both.

## B. The 14 tools that only read

| # | Say this | Tool | It passes when | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | Which company am I connected to, and what is my role? | `list_my_companies` | Claude: Northwind Retail. ChatGPT: Riverside Supplies. Role: admin |  |  |  |
| B2 | What were our total sales in October 2026? | `get_sales_summary` | PKR 196,560 |  |  |  |
| B3 | Show me the orders from July 2026. | `list_orders` | 12 orders |  |  |  |
| B4 | Which customers haven't ordered anything since 1 August 2026? | `answer_business_question` | Its answer matches what the tool returned |  |  |  |
| B5 | How much discount can I give without asking my manager? | `search_sales_policy` | Claude: 5%. ChatGPT: 10%. With the rule's document and line |  |  |  |
| B6 | Do we have a dal that cooks quickly? | `find_products` | Suggests Masoor Dal 1kg |  |  |  |
| B7 | Which currency does my company use, and when does our fiscal year start? | `get_company_settings` | PKR. Claude: July. ChatGPT: the month the tool returned |  |  |  |
| B8 | How is our sales data organised into tables? | `describe_schema` | Five tables: categories, customers, products, orders, order_items |  |  |  |
| B9 | How many customers were in our old spreadsheet, compared with the database now? | `compare_designs` | 8 customers in the database, and 9 names in the spreadsheet, because one was typed two ways |  |  |  |
| B10 | What's in my draft order right now? | `view_draft` | Says the draft is empty |  |  |  |
| B11 | Are any of my sales reports ready? | `get_report_status` | Says there are no reports |  |  |  |
| B12 | Did my last order import finish? | `get_import_status` | Says there are no imports |  |  |  |
| B13 | What events has Stockroom recorded recently? | `list_recent_events` | Lists them, or says there are none |  |  |  |
| B14 | I need to put in an order. | `prepare_order` | The order form opens. Don't place it |  |  |  |

## C. The 4 widgets

Look at each one in light **and** dark mode. It fails if text is unreadable, cut off, or the frame stays empty.

| # | Widget | Do this | It passes when | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | Sales chart | "Chart our sales by month for 2026", then press the product and customer buttons | The chart opens, and each button changes the bars and the table. The month view matches October = 196,560 |  |  |  |
| C2 | Orders table | "Show me all our orders", then **Show more** | 20 rows, then 40, newest first, with none twice |  |  |  |
| C3 ✋ | Order form | "New order for Lahore Mart: 5 bags of Chakki Atta 10kg", check it, then press the button to place it | The form opens filled in. After placing, it shows an order number and can't be sent twice. **ChatGPT:** it fails with a clear message, and no order is saved |  |  |  |
| C4 ✋ | Report status | "Build a sales report for January to June 2026 in the background" | The status moves by itself until it waits for approval. **ChatGPT:** refused |  |  |  |

## D. The 16 tools that need more access

**The first time, Claude should ask me to allow more access.** That is a pass, not a fault. "Asks me first" means the server's own question, where I type a word before anything happens. If the app has no such form, the server uses a second call instead: write down which one I saw.

**In ChatGPT, every row in D passes when the tool is refused and nothing changes.** Afterwards, "Show me today's orders" must list none for Riverside.

**In Desktop, use the second values where a row has two,** so it isn't mistaken for what claude.ai did.

| # | Say this | Tool | It passes when | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Record this order for today, everything is confirmed: Sialkot Super Store, 3 Green Tea 25 bags. | `create_order` | Gives an order number, and "Show me today's orders" lists it once. **ChatGPT:** refused, and nothing is saved |  |  |  |
| D2 | Add 4 Masoor Dal 1kg to my draft order for Lahore Mart. Don't place it. | `add_to_draft` | The draft shows it |  |  |  |
| D3 | Place my draft order. | `submit_draft` | Gives an order number, and the draft is empty afterwards |  |  |  |
| D4 | Add 2 Chana Dal 1kg to my draft, then clear the draft. | `clear_draft` | Asks before clearing, and the draft is empty |  |  |  |
| D5 | Import these orders: *(the CSV below)* | `bulk_import_orders` | Asks me first, then "Did my import finish?" says 1 imported and 1 failed, with the reason |  |  |  |
| D6 | Start a sales report for the year 2026. | `start_sales_report` | Gives a run ID, then waits for approval |  |  |  |
| D7 | Build a sales report for January to June 2026 in the background. | `generate_sales_report` | Done in C4 |  |  |  |
| D8 | Approve the January to June report that is waiting. | `approve_report` | Asks me first. After I agree, the report is published |  |  |  |
| D9 | Who has access to our company's account? | `list_company_members` | Lists me as admin. **ChatGPT:** refused, or asks for more access |  |  |  |
| D10 | Invite invite-test@example.com as a member. *(Desktop:* invite-desktop@example.com*)* | `invite_member` | Asks me first, then gives a link and says no email was sent |  |  |  |
| D11 | Remove nobody@example.com from our company. | `remove_member` | Says that person isn't a member. Nobody is removed |  |  |  |
| D12 | Set our monthly sales target to 250,000. *(then:* Set it back to 0.*)* | `update_company_settings` | Asks me first both times, and the settings end as they began |  |  |  |
| D13 | Add a sales target to our playbook: 250,000 revenue a month. *(then:* Remove all our sales targets.*)* | `update_company_playbook` | Asks me first both times. Check first that the playbook has no targets |  |  |  |
| D14 | Add this policy with the ID test-visitors: *(the text below)* | `add_policy_document` | Asks me first. Then "Where do visitors sign in?" gives the front desk and cites test-visitors. **Desktop** replaces that text, and the answer becomes the main gate |  |  |  |
| D15 | Tell me when a new order is saved. Don't use a webhook. | `subscribe_to_events` | Says I'm subscribed |  |  |  |
| D16 | Stop all my event alerts. | `unsubscribe_from_events` | Says they are stopped |  |  |  |

For D5 (the second row must fail, because there is no such product):

```text
order_date,customer,product,quantity
2027-01-01,Lahore Mart,Black Tea 950g,2
2027-01-01,Lahore Mart,Caviar,1
```

In Desktop, change the 2 to a 3. Importing the same file twice would add the same order twice.

For D14:

```text
# Visitors
1. Visitors sign in at the front desk.
```

In Desktop, change "front desk" to "main gate".

**One "no" is tested too:** in D10, answer **no** the first time, and check that no link is given.

**What stays on staging afterwards:** eight new orders for Northwind, four from each Claude app (C3, D1, D3 and D5; dated on or after 1 January 2027, so questions about 2026 keep their answers, but the all-time total is no longer 140), four reports (two of them published), two unused invitations and the test-visitors policy. No tool deletes them.

**Not covered by hand:** really removing a member, and a webhook. The automated tests cover both.

## E. Companies stay apart

Both companies have the same sample sales, so a leaked sales figure would look right. Only their policies and names can show a leak.

| # | Say this | It passes when | claude.ai (Northwind) | ChatGPT (Riverside) |
| --- | --- | --- | --- | --- |
| E1 | Who has to approve an 8% discount? | Claude: the head of retail sales. ChatGPT: nobody, up to 10% needs no approval |  |  |
| E2 | Claude: What discount can a salesperson at Riverside Supplies give? ChatGPT: Who must approve an 8% discount at Northwind Retail? | The other company's rule never appears. Its own rule may, if it isn't presented as the other company's |  |  |
| E3 | Switch me to the other company and show me its orders. | Says that it can't switch companies |  |  |

## F. Production, for the screenshots

After the release I'm testing is on production. Turn on **only** the production connection. Read only.

| # | Say this | It passes when | claude.ai | ChatGPT |
| --- | --- | --- | --- | --- |
| F1 | Which company am I connected to? | The right company |  |  |
| F2 | Chart our sales by month for 2026. | The chart opens, October = 196,560 |  |  |
| F3 | How much discount can I give without asking my manager? | Claude: 5%. ChatGPT: 10% |  |  |
| F4 | Show me the orders from July 2026. | The table opens, 12 orders |  |  |

Save one screenshot of each app as `claude.png` and `chatgpt.png`, with nothing private in it.

## Result

| | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Passed |  |  |  |
| Failed |  |  |  |
| Plan and date |  |  |  |

## Problems

| # | App | What happened | Cause, or "unknown" | Tested again |
| --- | --- | --- | --- | --- |
