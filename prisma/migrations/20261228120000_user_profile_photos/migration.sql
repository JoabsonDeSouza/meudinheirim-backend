-- CreateTable (idempotente: não falha se a tabela já existir)
CREATE TABLE IF NOT EXISTS "user_profile_photos" (
    "user_id" UUID NOT NULL,
    "content_type" VARCHAR(64) NOT NULL,
    "data" BYTEA NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "user_profile_photos_pkey" PRIMARY KEY ("user_id")
);

-- AddForeignKey (idempotente: só adiciona se a FK ainda não existir)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'user_profile_photos_user_id_fkey'
          AND conrelid = 'public."user_profile_photos"'::regclass
    ) THEN
        ALTER TABLE "user_profile_photos" ADD CONSTRAINT "user_profile_photos_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
