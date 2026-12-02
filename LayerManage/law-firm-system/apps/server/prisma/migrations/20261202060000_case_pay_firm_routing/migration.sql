CREATE TABLE "case_pay_firm_routing" (
    "scopeId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "directorId" TEXT,
    "exceptionReviewerId" TEXT,
    "financeIds" TEXT[] NOT NULL,
    CONSTRAINT "case_pay_firm_routing_pkey" PRIMARY KEY ("scopeId")
);
