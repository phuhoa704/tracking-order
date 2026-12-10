-- AlterTable
ALTER TABLE "CarrierConnection" ADD COLUMN     "webhookSecretHash" TEXT,
ADD COLUMN     "webhookSecretSetAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "CarrierConnection_webhookSecretHash_key" ON "CarrierConnection"("webhookSecretHash");

