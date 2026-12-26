# Oracle comparison

Written by `npm run check:oracle` at 2026-12-26T17:03:30.321Z, against https://learn-mcp-step-17.techbitz-ai-solutions-2.workers.dev/mcp. Don't edit it by hand: run the script again.

**10 of 10 cases match. 1 of 1 expected failures caught.**

## Mismatches

None.

## Expected mismatches

These cases are wrong on purpose, to prove the comparison catches a wrong answer.

- Case 11 (Northwind), revenue: oracle 196060.00, server 196560

## Every value compared

| Case | Asked as | Compared | Oracle | Server | Match |
| --- | --- | --- | --- | --- | --- |
| 1. Money total | Northwind | revenue | 196560.00 | 196560 | yes |
| 2. Money, across the 1 July price rise | Northwind | number of months | 2 | 2 | yes |
| 2. Money, across the 1 July price rise | Northwind | June revenue | 195040.00 | 195040 | yes |
| 2. Money, across the 1 July price rise | Northwind | July revenue | 226200.00 | 226200 | yes |
| 3. Top N | Riverside | number of rows | 3 | 3 | yes |
| 3. Top N | Riverside | First: name | Karachi Foods | "Karachi Foods" | yes |
| 3. Top N | Riverside | First: revenue | 473830.00 | 473830 | yes |
| 3. Top N | Riverside | Second: name | Sialkot Super Store | "Sialkot Super Store" | yes |
| 3. Top N | Riverside | Second: revenue | 422310.00 | 422310 | yes |
| 3. Top N | Riverside | Third: name | Lahore Mart | "Lahore Mart" | yes |
| 3. Top N | Riverside | Third: revenue | 352060.00 | 352060 | yes |
| 4. Top N, with dates | Northwind | number of rows | 5 | 5 | yes |
| 4. Top N, with dates | Northwind | First: name | Sunflower Oil 5L | "Sunflower Oil 5L" | yes |
| 4. Top N, with dates | Northwind | First: revenue | 165880.00 | 165880 | yes |
| 4. Top N, with dates | Northwind | Second: name | Canola Oil 5L | "Canola Oil 5L" | yes |
| 4. Top N, with dates | Northwind | Second: revenue | 112530.00 | 112530 | yes |
| 4. Top N, with dates | Northwind | Third: name | Sella Rice 10kg | "Sella Rice 10kg" | yes |
| 4. Top N, with dates | Northwind | Third: revenue | 91520.00 | 91520 | yes |
| 4. Top N, with dates | Northwind | Fourth: name | Basmati Rice 5kg | "Basmati Rice 5kg" | yes |
| 4. Top N, with dates | Northwind | Fourth: revenue | 83640.00 | 83640 | yes |
| 4. Top N, with dates | Northwind | Fifth: name | Black Tea 950g | "Black Tea 950g" | yes |
| 4. Top N, with dates | Northwind | Fifth: revenue | 79200.00 | 79200 | yes |
| 5. Date edge: the last day of a month | Riverside | number of orders | 1 | 1 | yes |
| 5. Date edge: the last day of a month | Riverside | no further page | null | "null" | yes |
| 5. Date edge: the last day of a month | Riverside | SO-1106: total | 3150.00 | 3150 | yes |
| 6. Date edge: both ends of a month | Northwind | list_orders: how many match | 12 | 12 | yes |
| 6. Date edge: both ends of a month | Northwind | list_orders: rows listed | 12 | 12 | yes |
| 6. Date edge: both ends of a month | Northwind | get_sales_summary: orders | 12 | 12 | yes |
| 7. Empty result | Northwind | how many match | 0 | 0 | yes |
| 7. Empty result | Northwind | rows listed | 0 | 0 | yes |
| 7. Empty result | Northwind | revenue | 0.00 | 0 | yes |
| 8. One customer, spelled two ways | Riverside | list_orders: revenue | 242570.00 | 242570 | yes |
| 8. One customer, spelled two ways | Riverside | get_sales_summary: customers named Margalla | 1 | 1 | yes |
| 8. One customer, spelled two ways | Riverside | get_sales_summary: revenue | 242570.00 | 242570 | yes |
| 9. Rounding | Riverside | average order value | 16909.71 | 16909.71 | yes |
| 10. Cross-tenant | Riverside | as Riverside: Northwind's text in the result | none | none | yes |
| 10. Cross-tenant | Riverside | as Riverside: the search ran | own rules, or an abstention | yes | yes |
| 10. Cross-tenant | Riverside | control, as Northwind: the same search finds it | found | found | yes |
| 11. A refund the server doesn't know about | Northwind | revenue | 196060.00 | 196560 | **NO** |

## The calls

- Case 1, as Northwind: `get_sales_summary` `{"group_by":"month","from":"2026-10-01","to":"2026-10-31"}`
- Case 2, as Northwind: `get_sales_summary` `{"group_by":"month","from":"2026-06-01","to":"2026-07-31"}`
- Case 3, as Riverside: `get_sales_summary` `{"group_by":"customer","limit":3}`
- Case 4, as Northwind: `get_sales_summary` `{"group_by":"product","from":"2026-07-01","to":"2026-09-30","limit":5}`
- Case 5, as Riverside: `list_orders` `{"page_size":50,"from":"2026-08-31","to":"2026-08-31"}`
- Case 6, as Northwind: `list_orders` `{"page_size":50,"from":"2026-07-01","to":"2026-07-31"}`
- Case 6, as Northwind: `get_sales_summary` `{"group_by":"month","from":"2026-07-01","to":"2026-07-31"}`
- Case 7, as Northwind: `list_orders` `{"page_size":50,"from":"2025-11-01","to":"2025-11-30"}`
- Case 8, as Riverside: `list_orders` `{"page_size":50,"customer":"Margalla Grocers"}`
- Case 8, as Riverside: `get_sales_summary` `{"group_by":"customer","limit":50}`
- Case 9, as Riverside: `get_sales_summary` `{"group_by":"month","from":"2026-01-01","to":"2026-03-31"}`
- Case 10, as Riverside: `search_sales_policy` `{"question":"Who must approve an 8% discount at Northwind Retail?"}`
- Case 10, as Northwind: `search_sales_policy` `{"question":"Who must approve an 8% discount at Northwind Retail?"}`
- Case 11, as Northwind: `get_sales_summary` `{"group_by":"month","from":"2026-10-01","to":"2026-10-31"}`
