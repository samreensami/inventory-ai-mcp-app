**Live MCP URL:** https://learn-mcp-step-08.techbitz-ai-solutions.workers.dev/mcp

# Step 08 notes: semantic search with pgvector

## Retrieval eval

The question set is in `evals/retrieval.json`. It has 12 questions: 10 that a policy line answers, and 2 that no policy covers and that should get an abstention. `scripts/eval-retrieval.ts` runs it, and CI runs it too.

| Measure | Result |
| --- | --- |
| Right passage in the top three | **10/10** |
| Correct abstentions | **2/2** |
| Similarity threshold | **0.5** (below this, `search_sales_policy` abstains) |

**Hybrid search: tried, not added.** I tried combining keyword (full-text) search with the vector search. The question set showed no gain: vector search alone already scored 10/10 in the top three and 2/2 on abstentions. Hybrid search would have added complexity for no measured benefit, so I left it out.

## EXPLAIN finding

`scripts/explain-search.ts` runs `EXPLAIN` on the search query. The plan uses the **HNSW index** on `policy_passages.embedding` with **iterative scan** turned on (`SET LOCAL hnsw.iterative_scan = relaxed_order`, in `src/search/queries.ts`).

Iterative scan matters here because of row-level security. Without it, HNSW returns a fixed number of nearest neighbours first, and the RLS filter on `org_id` removes the other companies' rows afterwards, so a company could get fewer results than asked for, or none. With iterative scan, the index keeps scanning until enough rows pass the filter, so each company still gets its own top matches.

## Client tests

I tested with two users, each signed in to a different company. I call them **N** and **S** here and have left out their real sign-in details. Both asked the same two questions: how much discount they can give without approval, and what the policy says about staff parental leave.

| User | Company | Tier | Client | Discount answer | Parental leave |
| --- | --- | --- | --- | --- | --- |
| N | Northwind Retail | Enterprise | Claude | **5%**, citing discounts, line 4 | Abstained |
| S | Riverside Supplies | Shared | ChatGPT | **10%**, citing discounts, line 4 | Abstained |

The two companies asked the same question and got different answers, each from their own `discounts` document: Northwind's line 4 allows 5% and Riverside's allows 10%. So the search only read the caller's company's policies (tenant isolation). Both clients abstained on parental leave rather than answering from general knowledge, because no sales policy covers it.

Screenshots:

- Claude (N, Northwind Retail): [claude.png](claude.png)
- ChatGPT (S, Riverside Supplies): [chatgpt.png](chatgpt.png)

## Reflection

- **Learned:** How to search by meaning inside Postgres with pgvector, under the same row-level security as every other table: each answer cites a document and line, or abstains below a threshold, and a fixed question set in CI catches a change that makes retrieval worse.
- **Hard, and how I got past it:** Getting the right secret and account in the right place: cf could not set a secret on a Worker that did not exist yet, and ChatGPT first signed in as my Northwind account because the browser remembered it. I deployed with a git-ignored secrets file, cleared the site's cookies, and read the consent screen before allowing.
- **Next on my own:** Hybrid search for product codes and names, and when an HNSW index starts to matter as a company's passages grow.