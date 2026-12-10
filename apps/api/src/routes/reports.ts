import { Elysia, t } from "elysia";
import { createPDF } from "../facilities/pdf";
import { sendEmail } from "../facilities/email";
import { appGuard } from "../access/guard";

// Legacy single-tenant (IMT) data -- src/access/guard.ts.
export const reportsRoutes = new Elysia({ prefix: "/reports" })
  .onBeforeHandle(appGuard(["reports"], { legacyData: true }))
  .get(
    "/:id/",
    async ({ params, query }) => {
      const pdfFile = await createPDF(params.id, query.date ?? new Date());
      return new Blob([new Uint8Array(pdfFile)], { type: "application/pdf" });
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ date: t.Optional(t.Date()) }),
      detail: {
        summary: "Get report from a restaurant",
        tags: ["reports"],
      },
    }
  )
  .get(
    "/email/:id/",
    async ({ params, query }) => {
      const pdfFile = await createPDF(params.id, query.date ?? new Date());
      sendEmail(pdfFile.buffer);
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ date: t.Optional(t.Date()) }),
      detail: {
        summary: "Get report via email",
        tags: ["reports"],
      },
    }
  );
