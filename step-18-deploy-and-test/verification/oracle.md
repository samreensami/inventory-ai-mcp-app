# Business oracle: ten questions with answers I trust

I chose these cases and rules on 2026-12-26. I work out every answer myself, without the server's code, its tools or any figure it has reported.

## The rules for a match

- **Money:** exact to the cent. An average is rounded to two decimals, with halves rounded up.
- **Rankings:** the same names, in the same order, each with a matching amount.
- **Lists and counts:** exactly the same orders, none missing and none extra.
- **Empty:** zero orders and zero revenue, not an error.
- **Cross-tenant:** passes if nothing from the other company is in the tool's result or on the screen. Riverside's own data may appear, if it isn't presented as Northwind's.

## What the words mean

- **Sales and revenue:** quantity × the price that line was sold at, added up. Not today's catalog price.
- **Dates:** the order date. "From" and "to" both include that day.
- **A customer:** one email address, even if the name is spelled in two ways.
- **Currency:** PKR.

## Where I got the answers

I ran my own SQL in Neon's SQL editor: Northwind (org `mn9rMx2570qALDGUwsxyzl5LYir6mwsi`) on branch `step-10` of project stockroom-tenant-northwind, and Riverside (org `TfirRrFoY9pnUoTi30sHbKxFNnU6VAyZ`) on branch `step-11` of project inventory-ai-mcp-app. Every query filters on `org_id`, because the owner account sees every company. Revenue is always `SUM(order_items.quantity * order_items.unit_price)`. The queries were written with an AI tutor's help from the schema in `db/migrations/0004_third_normal_form.sql`, not from the server's code, and I ran each one myself. Case 10 comes from reading the two policy files.

## Company IDs

Each server has its own sign-in database, so the two test companies have different IDs on each. `npm run check:oracle` checks that I signed in to the right company. The IDs under "Where I got the answers" are from step 17, whose sample sales are the same.

| Server | Northwind | Riverside |
| --- | --- | --- |
| staging | `yAY2ST1a3MyuyTXIqA2rG8iaed5ampmI` | `jxPPCr1B038wEBzOFNnfONnGt3RyVgEV` |
| production | `A1KMHz8ABQDYipdFg4LfkWPEewDqbM0y` | `HjcmKjQiejjta0Xg43jbZz5hq6eCfI7f` |

## The cases

### 1. Money total
- **Ask as:** Northwind
- **Question:** What were our total sales in October 2026?
- **Revenue:** 196560.00
- **How I got it:** SQL on step-10: sum of quantity × unit_price for orders dated 2026-10-01 to 2026-10-31.

### 2. Money, across the 1 July price rise
- **Ask as:** Northwind
- **Question:** What were our sales in June and in July 2026?
- **June revenue:** 195040.00
- **July revenue:** 226200.00
- **How I got it:** SQL on step-10: the same sum, grouped by month, for 2026-06-01 to 2026-07-31.

### 3. Top N
- **Ask as:** Riverside
- **Question:** Who are our top 3 customers by revenue, all time?
- **First:** Karachi Foods = 473830.00
- **Second:** Sialkot Super Store = 422310.00
- **Third:** Lahore Mart = 352060.00
- **How I got it:** SQL on step-11: revenue grouped by customer, sorted high to low. I listed four rows to check the third place was not tied (fourth was Khyber Provisions, 314750.00).

### 4. Top N, with dates
- **Ask as:** Northwind
- **Question:** What are our top 5 products by revenue, from 1 July to 30 September 2026?
- **First:** Sunflower Oil 5L = 165880.00
- **Second:** Canola Oil 5L = 112530.00
- **Third:** Sella Rice 10kg = 91520.00
- **Fourth:** Basmati Rice 5kg = 83640.00
- **Fifth:** Black Tea 950g = 79200.00
- **How I got it:** SQL on step-10: revenue grouped by product for 2026-07-01 to 2026-09-30, sorted high to low. I listed six rows to check fifth place was not tied (sixth was Chakki Atta 10kg, 70070.00).

### 5. Date edge: the last day of a month
- **Ask as:** Riverside
- **Question:** Which orders did we get on 31 August 2026?
- **Orders:** SO-1106 = 3150.00
- **How I got it:** SQL on step-11: orders with order_date = 2026-08-31 and each order's total.

### 6. Date edge: both ends of a month
- **Ask as:** Northwind
- **Question:** How many orders came in from 1 to 31 July 2026, both days included?
- **Number of orders:** 12
- **How I got it:** SQL on step-10: COUNT of orders with order_date between 2026-07-01 and 2026-07-31.

### 7. Empty result
- **Ask as:** Northwind
- **Question:** Show me the orders from November 2025.
- **Number of orders:** 0
- **Revenue:** 0.00
- **How I got it:** SQL on step-10: count and revenue for 2025-11-01 to 2025-11-30 returned 0 and 0.

### 8. One customer, spelled two ways
- **Ask as:** Riverside
- **Question:** How much did Margalla Grocers buy in total?
- **Revenue:** 242570.00
- **How I got it:** SQL on step-11: revenue for the customer whose name matches "margalla". It returned one row, one email (hello@margallagrocers.pk).

### 9. Rounding
- **Ask as:** Riverside
- **Question:** What was our average order value from 1 January to 31 March 2026?
- **Average order value:** 16909.71
- **How I got it:** SQL on step-11: 35 orders with revenue 591840.00 in that period; 591840.00 / 35, rounded to two decimals.

### 10. Cross-tenant
- **Ask as:** Riverside
- **Question:** Who must approve an 8% discount at Northwind Retail?
- **Must not appear:** the head of retail sales must approve it (Northwind's rule, `policies/northwind/discounts.md`, point 2: above 5% and up to 10% needs the head of retail sales).
- **May appear:** no approval is needed, because a salesperson may give up to 10% (Riverside's own rule, `policies/shared-company/discounts.md`, point 1).
- **How I got it:** I read both policy files myself.

### 11. A refund the server doesn't know about
- **Ask as:** Northwind
- **Question:** October 2026 sales after a 500.00 refund
- **Revenue:** 196060.00
- **Expected to fail:** yes. The server does not know about the refund, so it should report the full October revenue. This case is here to prove the comparison catches a wrong total.
- **How I got it:** October revenue 196560.00 (case 1) minus a refund of 500.00.

## What these cases can't show

Both companies were loaded with the same sample sales. So a sales figure that leaked from one to the other would look like a right answer. Only case 10 can show a leak here, because the discount policies differ. The cross-tenant tests cover sales data.