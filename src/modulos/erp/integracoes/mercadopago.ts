import { z } from 'zod';
import { env } from '../../../config/env.js';
import { ErroApi } from '../../../core/erros.js';
import { zUuid } from '../../../core/http.js';

/**
 * Mercado Pago — Pix com QR Code (Checkout Transparente, API de pagamentos):
 * https://www.mercadopago.com.br/developers/pt/docs/checkout-api-payments/integration-configuration/integrate-pix
 *  - POST /v1/payments com payment_method_id "pix": a resposta traz o copia e cola (point_of_interaction.transaction_data
 *    .qr_code); o QR Code é gerado dele na tela. X-Idempotency-Key obrigatório (vai o id da nossa cobrança).
 *  - payer.email é obrigatório: vai o do cadastro do cliente ou o e-mail padrão da configuração.
 *  - date_of_expiration: de 30 minutos a 30 dias (padrão do Mercado Pago: 24 h).
 *  - GET /v1/payments/{id}: o sistema consulta até ficar pago (sem precisar da API publicada na internet).
 *  - PUT /v1/payments/{id} { status: "cancelled" }: cancela a cobrança pendente.
 *  - Autenticação: Authorization: Bearer <Access Token> (produção "APP_USR-…"; teste "TEST-…"). Só no servidor.
 */
const urlBase = () => env.MERCADOPAGO_URL || 'https://api.mercadopago.com';

/** Configuração da integração (o config jsonb guardado na tabela integracoes) */
export const zConfigMercadoPago = z.object({
  /** Forma de pagamento (Pix) da frente de caixa que gera o QR Code */
  formaPagamentoId: zUuid.nullable().default(null),
  /** Validade do QR Code (o Mercado Pago aceita de 30 minutos a 30 dias) */
  validadeMinutos: z.coerce.number().int().min(30, 'O Mercado Pago aceita no mínimo 30 minutos').max(43_200, 'No máximo 30 dias').default(30),
  /** payer.email: o Mercado Pago exige; vai este quando o cliente da venda não tem e-mail */
  emailPagador: z.string().trim().toLowerCase().email('E-mail inválido'),
  /** description: aparece para quem paga */
  descricao: z.string().trim().min(1, 'Campo obrigatório').max(60).default('Compra na loja'),
});
export type ConfigMercadoPago = z.infer<typeof zConfigMercadoPago>;

/** Conta do Access Token (GET /users/me) */
export interface ContaMercadoPago {
  id: string;
  apelido: string;
  email: string | null;
  /** Token de teste (TEST-…): as cobranças não são reais */
  teste: boolean;
}

export type SituacaoPix = 'pendente' | 'pago' | 'cancelado' | 'expirado' | 'recusado' | 'devolvido';

interface PagamentoMp {
  id: number | string;
  status?: string;
  status_detail?: string;
  date_approved?: string | null;
  date_of_expiration?: string | null;
  point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string; ticket_url?: string } };
}

/** status do Mercado Pago → situação da cobrança (cancelado por vencimento = expirado) */
export function situacaoDe(p: Pick<PagamentoMp, 'status' | 'status_detail'>): SituacaoPix {
  switch (p.status) {
    case 'approved':
      return 'pago';
    case 'cancelled':
      return p.status_detail === 'expired' ? 'expirado' : 'cancelado';
    case 'rejected':
      return 'recusado';
    case 'refunded':
    case 'charged_back':
      return 'devolvido';
    default:
      return 'pendente';
  }
}

/** Data no formato do Mercado Pago, no horário de Brasília (2026-11-22T15:30:00.000-03:00) */
export const dataMercadoPago = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().replace('Z', '-03:00');

async function chamar<T>(token: string, metodo: 'GET' | 'POST' | 'PUT', caminho: string, corpo?: unknown, idempotencia?: string): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`${urlBase()}${caminho}`, {
      method: metodo,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(corpo !== undefined && { 'content-type': 'application/json' }),
        ...(idempotencia && { 'x-idempotency-key': idempotencia }),
      },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ErroApi(502, 'Não foi possível falar com o Mercado Pago agora. Confira a internet do servidor e tente de novo.', 'mercadopago_indisponivel');
  }
  const texto = await r.text();
  let dados: unknown = null;
  try {
    dados = texto ? JSON.parse(texto) : null;
  } catch {
    // resposta que não é JSON: vai como texto na mensagem de erro
  }
  if (!r.ok) throw erroDoMercadoPago(r.status, dados, texto);
  return dados as T;
}

function erroDoMercadoPago(status: number, dados: unknown, texto: string) {
  const o = dados && typeof dados === 'object' ? (dados as Record<string, unknown>) : {};
  const causa = Array.isArray(o.cause) ? (o.cause[0] as { code?: number | string; description?: string } | undefined) : undefined;
  const msg = [o.message, causa?.description, o.error].find((v): v is string => typeof v === 'string' && !!v) ?? (texto && texto.length <= 200 ? texto : '');
  const bruto = `${msg} ${texto}`.toLowerCase();
  if (status === 401) return new ErroApi(422, 'O Mercado Pago recusou o Access Token. Confira se ele foi copiado inteiro (começa com APP_USR-) e se a aplicação continua ativa.', 'mercadopago_token');
  if (status === 403) return new ErroApi(422, `O Access Token não tem permissão para esta operação no Mercado Pago${msg ? `: ${msg}` : ''}.`, 'mercadopago_permissao');
  if (bruto.includes('without key enabled') || String(causa?.code) === '13253')
    return new ErroApi(422, 'A conta do Mercado Pago não tem chave Pix cadastrada. No app do Mercado Pago, cadastre uma chave Pix e tente de novo.', 'mercadopago_sem_chave_pix');
  if (status === 404) return new ErroApi(404, 'Cobrança não encontrada no Mercado Pago.', 'mercadopago_nao_encontrado');
  if (status === 429) return new ErroApi(503, 'O Mercado Pago pediu um intervalo (muitas consultas seguidas). Tente de novo em instantes.', 'mercadopago_ocupado');
  return new ErroApi(422, `O Mercado Pago recusou o pedido (HTTP ${status})${msg ? `: ${msg}` : ''}.`, 'mercadopago_recusou');
}

/** Confere o Access Token e devolve a conta dele (só contas do Brasil têm Pix) */
export async function contaMercadoPago(token: string): Promise<ContaMercadoPago> {
  const u = await chamar<{ id?: number | string; nickname?: string; email?: string; site_id?: string }>(token, 'GET', '/users/me');
  if (u.site_id && u.site_id !== 'MLB') throw new ErroApi(422, 'A conta deste Access Token não é do Mercado Pago Brasil: o Pix só funciona em contas do Brasil.', 'mercadopago_pais');
  return { id: String(u.id ?? ''), apelido: u.nickname ?? '', email: u.email ?? null, teste: token.startsWith('TEST-') };
}

/** Cria a cobrança Pix; `id` (a nossa cobrança) vai como chave de idempotência */
export async function criarPixMercadoPago(
  token: string,
  c: { id: string; valor: number; descricao: string; email: string; documento?: string | null; referencia?: string | null; expiraEm: Date },
) {
  const doc = (c.documento ?? '').replace(/\D/g, '');
  const corpo = {
    transaction_amount: c.valor,
    description: c.descricao,
    payment_method_id: 'pix',
    payer: { email: c.email, ...((doc.length === 11 || doc.length === 14) && { identification: { type: doc.length === 11 ? 'CPF' : 'CNPJ', number: doc } }) },
    date_of_expiration: dataMercadoPago(c.expiraEm),
    ...(c.referencia && { external_reference: c.referencia.slice(0, 64) }),
  };
  const p = await chamar<PagamentoMp>(token, 'POST', '/v1/payments', corpo, c.id);
  const copiaCola = p.point_of_interaction?.transaction_data?.qr_code;
  if (!copiaCola) throw new ErroApi(502, 'O Mercado Pago criou a cobrança, mas não devolveu o código Pix.', 'mercadopago_resposta');
  return { idExterno: String(p.id), copiaCola, situacao: situacaoDe(p), expiraEm: p.date_of_expiration ?? null };
}

export async function consultarPixMercadoPago(token: string, idExterno: string) {
  const p = await chamar<PagamentoMp>(token, 'GET', `/v1/payments/${encodeURIComponent(idExterno)}`);
  return { situacao: situacaoDe(p), pagoEm: p.date_approved ?? null };
}

/** Cancela a cobrança pendente; se o Mercado Pago não deixar (já paga, por exemplo), devolve a situação atual dele */
export async function cancelarPixMercadoPago(token: string, idExterno: string) {
  try {
    const p = await chamar<PagamentoMp>(token, 'PUT', `/v1/payments/${encodeURIComponent(idExterno)}`, { status: 'cancelled' });
    return { situacao: situacaoDe(p), pagoEm: p.date_approved ?? null };
  } catch (e) {
    if (e instanceof ErroApi && e.status === 422) return consultarPixMercadoPago(token, idExterno);
    throw e;
  }
}
