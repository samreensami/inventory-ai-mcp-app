import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerPrepareOrder } from "./tools/prepare-order";
import { registerRemoveMember } from "./tools/remove-member";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerWidgetResources } from "./widgets/resources";
import { registerDraftTools } from "./tools/drafts";
import { registerSkills } from "./skills/source";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerStartSalesReport } from "./tools/start-sales-report";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerApproveReport } from "./tools/approve-report";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerReportTasks } from "./tools/report-tasks";
import { registerEventTools } from "./tools/events";
import { guardTools } from "./tools/guard";

// Every list and read result here depends on who is asking, so none of it may
// sit in a shared cache where one company's answer could reach another.
// (The SDK's default is already private; we say it out loud.)
const PRIVATE = { ttlMs: 0, cacheScope: "private" } as const;

/**
 * The factory: builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this on every request, so each request gets its own
 * server and its own registrations. Nothing here is shared between requests:
 * the sales data lives in Neon and sign-in data in D1, which is what lets any
 * copy of the Worker answer any request. Who is calling arrives with each
 * request (ctx.http.authInfo), set by src/index.ts.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-17",
      version: "0.12.0",
    },
    {
      cacheHints: {
        "tools/list": PRIVATE,
      },
    },
  );

  // Step 16: every tool registered below is recorded and limited (src/tools/guard.ts).
  guardTools(server);

  // Tools: the model decides when to call them. Every sales tool runs fixed
  // SQL inside forTenant() (src/db/tenant.ts): one transaction, one company,
  // under row-level security. create_order is the only one that writes (also when the order form calls it).
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  registerCreateOrder(server);
  // Step 9: opens the order form (read-only); the form places the order with create_order.
  registerPrepareOrder(server);
  registerListCompanyMembers(server);

  // The company itself (step 7). The company always comes from the tenant
  // context; no tool takes it as input, and none switches it.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerInviteMember(server);
  registerRemoveMember(server);

  // Search by meaning (step 8): the company's own policies and products,
  // embedded with bge-m3, searched with pgvector under the same row-level
  // security. Both cite what they found, or abstain.
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  // Admins only: add or replace a policy, embedded through the AI binding.
  registerAddPolicyDocument(server);

  // Admins only (step 10): the company's playbook, served to its members as
  // the company-playbook skill.
  registerUpdateCompanyPlaybook(server);

  // Step 11: a draft order built over several messages, kept in the user's own
  // UserState Durable Object, then saved in Neon by submit_draft.
  registerDraftTools(server);

  // Step 12: background order imports. bulk_import_orders queues the rows and
  // answers at once; the queue consumer (src/imports/consumer.ts) writes them.
  registerBulkImportOrders(server);
  registerGetImportStatus(server);

  // Step 13: sales reports built by the generate_sales_report Workflow
  // (src/reports/workflow.ts): start one, follow it, and (admins) approve it.
  registerStartSalesReport(server);
  registerGetReportStatus(server);
  registerApproveReport(server);

  // Step 14: the same reports as MCP tasks (the Tasks extension). The task ID
  // is the Workflow instance ID; tasks/get, tasks/update and tasks/cancel
  // check every task against the caller's company and user. The step 13
  // tools above stay as the fallback for clients without Tasks.
  registerGenerateSalesReport(server);
  registerReportTasks(server);

  // Step 15: events (order.created, sales.threshold_reached). Written to the
  // outbox with the order, published through the queue, delivered to the
  // company's subscribed members; list_recent_events is the fallback.
  registerEventTools(server);

  // Widgets (step 9): the ui:// resources that MCP Apps hosts render for
  // list_orders, get_sales_summary and prepare_order. The HTML is the same for every company; the data arrives
  // only in tool results, each checked against the caller's company.
  registerWidgetResources(server);

  // Skills over MCP (step 10): know-how that teaches the model to use the
  // tools above for a whole task. Served through skills/list, skills/get and
  // resources/read on skill:// URIs, all private to the caller (src/skills/source.ts).
  registerSkills(server);

  return server;
}
