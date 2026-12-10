-- REQ-F-03 (#201): ICD-10 code library + client diagnoses.
-- CreateTable
CREATE TABLE "icd_code" (
    "code" TEXT NOT NULL PRIMARY KEY,
    "searchCode" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "billable" BOOLEAN NOT NULL DEFAULT true,
    "isCommon" BOOLEAN NOT NULL DEFAULT false,
    "version" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "client_diagnosis" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "clientId" TEXT NOT NULL,
    "icdCode" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "addedById" TEXT,
    "addedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" DATETIME,
    "removedById" TEXT,
    CONSTRAINT "client_diagnosis_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "client" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "client_diagnosis_icdCode_fkey" FOREIGN KEY ("icdCode") REFERENCES "icd_code" ("code") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "client_diagnosis_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "user" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "client_diagnosis_removedById_fkey" FOREIGN KEY ("removedById") REFERENCES "user" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);


-- CreateIndex
CREATE UNIQUE INDEX "icd_code_searchCode_key" ON "icd_code"("searchCode");

-- CreateIndex
CREATE INDEX "icd_code_active_isCommon_idx" ON "icd_code"("active", "isCommon");

-- CreateIndex
CREATE INDEX "icd_code_category_idx" ON "icd_code"("category");

-- CreateIndex
CREATE INDEX "client_diagnosis_clientId_removedAt_idx" ON "client_diagnosis"("clientId", "removedAt");

-- CreateIndex
CREATE INDEX "client_diagnosis_icdCode_idx" ON "client_diagnosis"("icdCode");
