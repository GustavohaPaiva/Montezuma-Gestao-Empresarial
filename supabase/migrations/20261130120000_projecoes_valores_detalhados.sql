-- Valores detalhados opcionais da projeção comercial
-- (investimento / financiado / flag de exibição; recurso próprio é derivado no app)

ALTER TABLE public.projecoes
  ADD COLUMN IF NOT EXISTS valor_investimento numeric(14,2) DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS valor_financiado numeric(14,2) DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS exibir_valores_detalhados boolean DEFAULT false NOT NULL;
