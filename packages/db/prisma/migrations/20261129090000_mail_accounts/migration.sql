-- Gmail via mot de passe d'application (IMAP / SMTP), secret chiffré.
CREATE TABLE "mail_accounts" (
    "org_id" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'gmail',
    "email" TEXT NOT NULL,
    "password_sealed" TEXT NOT NULL,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mail_accounts_pkey" PRIMARY KEY ("org_id")
);
