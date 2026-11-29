-- A business must keep an existing owner. Removing an account must not remove its businesses.
BEGIN;
ALTER TABLE "Business" DROP CONSTRAINT "Business_userId_fkey";
ALTER TABLE "Business" ADD CONSTRAINT "Business_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
COMMIT;
