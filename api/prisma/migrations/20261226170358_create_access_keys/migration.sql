-- CreateTable
CREATE TABLE "accessKey" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accessKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "accessKey_keyHash_key" ON "accessKey"("keyHash");

-- CreateIndex
CREATE INDEX "accessKey_userId_idx" ON "accessKey"("userId");

-- AddForeignKey
ALTER TABLE "accessKey" ADD CONSTRAINT "accessKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
