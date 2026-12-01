CREATE TABLE "invoice_file" (
    "id" TEXT NOT NULL,
    "invoiceRequestId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_file_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "invoice_file_invoiceRequestId_idx" ON "invoice_file"("invoiceRequestId");
ALTER TABLE "invoice_file" ADD CONSTRAINT "invoice_file_invoiceRequestId_fkey"
  FOREIGN KEY ("invoiceRequestId") REFERENCES "invoice_request"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
