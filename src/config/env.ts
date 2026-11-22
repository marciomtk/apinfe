import 'dotenv/config';
import { z } from 'zod';

/**
 * Variáveis de ambiente da API (núcleo). As variáveis do módulo fiscal continuam em src/config.ts.
 * Validadas na subida: a API não sobe com configuração incompleta.
 */
const esquema = z.object({
  PORT: z.coerce.number().int().default(3333),
  DATABASE_URL: z.string().url('DATABASE_URL inválida (lembre do URL-encoding de caracteres especiais da senha)'),
  /** Role usada em cada transação (SET LOCAL ROLE) para o RLS valer; vazio = não troca de role */
  DB_ROLE_APP: z.string().default('rinoerp_app'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  /** Conexões mantidas sempre abertas (abertas já na subida) */
  DB_POOL_MIN: z.coerce.number().int().min(0).default(4),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET precisa de ao menos 32 caracteres'),
  JWT_EXPIRA_EM: z.string().default('8h'),
  /** Origens liberadas para o frontend (separadas por vírgula) */
  CORS_ORIGENS: z.string().default('http://localhost:5173'),
  /** URL do frontend, usada nos links de convite e de recuperação de senha */
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),
  /** smtp = envia de verdade; console = só mostra no terminal (desenvolvimento e testes) */
  EMAIL_MODO: z.enum(['smtp', 'console']).default('smtp'),
  /** E-mail transacional (recuperação de senha). Sem SMTP_HOST, o envio falha com mensagem clara. */
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().default(465),
  SMTP_SECURE: z.string().default('true').transform((v) => v !== 'false'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  /** Cloudflare R2 (versões dos apps Electron, área /adm). Sem as chaves, a tela de versões só consulta o histórico. */
  R2_ACCOUNT_ID: z.string().default(''),
  R2_ACCESS_KEY_ID: z.string().default(''),
  R2_SECRET_ACCESS_KEY: z.string().default(''),
  R2_BUCKET: z.string().default(''),
  /** Bucket PRIVADO dos anexos (comprovantes, boletos, notas): sem acesso público; download só por link assinado da API */
  R2_BUCKET_ANEXOS: z.string().default(''),
  /** Endereço público do bucket (domínio próprio ou r2.dev): de onde os apps baixam as atualizações */
  R2_URL_PUBLICA: z.string().default('').transform((v) => v.replace(/\/+$/, '')),
  /** Endpoint S3 alternativo; vazio = https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com */
  R2_ENDPOINT: z.string().default(''),
  /** Chave (32 bytes em base64) que criptografa segredos guardados no banco, como a chave privada da Cora */
  CHAVE_CIFRAGEM: z.string().default(''),
  /** Endereço público da API (ex.: https://api.seudominio.com.br), usado nos webhooks (Cora). Sem barra no fim. */
  API_URL_PUBLICA: z.string().default('').transform((v) => v.replace(/\/+$/, '')),
  /** Chave da API comercial do CNPJá (consulta de CNPJ); vazio = API aberta, com poucas consultas por minuto */
  CNPJA_CHAVE: z.string().default(''),
  /** Só para testes: troca o endereço da API da Cora (vazio = endereços oficiais) */
  CORA_URL: z.string().default(''),
  /** Só para testes: troca o endereço da API de checkout da InfinitePay (vazio = https://api.checkout.infinitepay.io) */
  INFINITEPAY_URL: z.string().default(''),
  /** Só para testes: troca o endereço da API do Mercado Pago (vazio = https://api.mercadopago.com) */
  MERCADOPAGO_URL: z.string().default(''),
  /** Endereço da API do Gemini (só para testes; vazio = oficial) */
  GEMINI_URL: z.string().default(''),
  /** Só para testes: trocam os endereços do DuckDuckGo e do Bing na busca de imagens de produto */
  IMAGENS_DDG_URL: z.string().default(''),
  IMAGENS_BING_URL: z.string().default(''),
  /** Só para testes: deixa o download de imagem acessar 127.0.0.1 (em produção a rede interna é recusada) */
  IMAGENS_PERMITIR_LOCAL: z
    .string()
    .default('')
    .transform((v) => v === 'true')
    .or(z.boolean()),
  /** Só para testes: trocam os endereços das APIs das tabelas fiscais (vazio = endereços oficiais) */
  IBPT_URL: z.string().default(''),
  CCLASSTRIB_URL: z.string().default(''),
  /** Só para testes: base das tabelas externas do SPED (vazio = https://www.sped.fazenda.gov.br/spedtabelas) */
  SPED_URL: z.string().default(''),
  /** Só para testes: troca o endereço do painel de revenda do Beija-Flor (vazio = https://revenda.beijaflorerp.com.br) */
  BEIJAFLOR_URL: z.string().default(''),
  /** Só para testes: troca o endereço da lista de municípios (vazio = API de localidades do IBGE) */
  MUNICIPIOS_URL: z.string().default(''),
  /** Só para testes: troca o endereço do Convênio ICMS 142/18 no CONFAZ (vazio = página oficial; tabela de CEST) */
  CEST_URL: z.string().default(''),
});

const resultado = esquema.safeParse(process.env);
if (!resultado.success) {
  const erros = resultado.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Configuração inválida no .env:\n${erros}`);
}

export const env = resultado.data;
