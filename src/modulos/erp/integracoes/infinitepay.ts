import { z } from 'zod';
import { env } from '../../../config/env.js';
import { ErroApi } from '../../../core/erros.js';

/**
 * InfinitePay — checkout integrado (link de pagamento). Documentação: https://www.infinitepay.io/checkout-documentacao
 *  - POST /links cria o link: o cliente paga na página da InfinitePay, com Pix ou cartão de crédito (até 12x). A API
 *    não devolve o QR Code do Pix: ele aparece na página do link.
 *  - A conta é identificada pela InfiniteTag (handle, sem o $). A chave de API (cabeçalho X-Api-Key, "inchk_…") é
 *    opcional e libera as opções do link (parcelas sem juros, desconto no Pix, validade, pagamento único). Só no servidor.
 *  - Não há ambiente de teste: todo link é real (só cobra se alguém pagar). Valor mínimo: R$ 1,00. Preço em centavos.
 *  - A conta precisa de "Habilitar checkout integrado" ligado (Configurações → Checkout, no app ou na conta web).
 */
const urlBase = () => env.INFINITEPAY_URL || 'https://api.checkout.infinitepay.io';

/** Configuração da integração (o config jsonb guardado na tabela integracoes) */
export const zConfigInfinitePay = z.object({
  /** InfiniteTag: o nome de usuário na InfinitePay, sem o $ */
  handle: z
    .string()
    .trim()
    .transform((v) => v.replace(/^\$/, ''))
    .pipe(z.string().regex(/^[A-Za-z0-9_.-]{2,60}$/, 'Informe a InfiniteTag sem o $ e sem espaços')),
  /** options.assured_installments: até quantas parcelas os juros ficam com a loja (0 = o cliente paga os juros) */
  parcelasSemJuros: z.coerce.number().int().min(0).max(12).default(0),
  /** options.discounts.pix: desconto (%) para quem paga com Pix (0 = sem desconto) */
  descontoPix: z.coerce
    .number()
    .min(0)
    .max(99, 'O desconto vai até 99%')
    .default(0)
    .transform((v) => Math.round(v * 100) / 100),
  /** options.valid_until = criação + N minutos (0 = o link não expira) */
  validadeMinutos: z.coerce.number().int().min(0).max(525_600).default(0),
  /** options.single_payment: o link aceita um pagamento só */
  pagamentoUnico: z.boolean().default(false),
  /** customer: nome, e-mail e telefone do cliente já preenchidos no checkout */
  enviarCliente: z.boolean().default(true),
  /** redirect_url: para onde o cliente vai depois de pagar (vazio = comprovante da InfinitePay) */
  redirectUrl: z
    .union([z.literal(''), z.string().trim().url('Endereço inválido').refine((v) => v.startsWith('https://'), 'Use um endereço que começa com https://')])
    .default(''),
});
export type ConfigInfinitePay = z.infer<typeof zConfigInfinitePay>;

/** Opções do link que a InfinitePay só aceita com a chave de API */
export const opcoesSemChave = (c: ConfigInfinitePay) =>
  Object.fromEntries(
    (
      [
        ['parcelasSemJuros', c.parcelasSemJuros > 0],
        ['descontoPix', c.descontoPix > 0],
        ['validadeMinutos', c.validadeMinutos > 0],
        ['pagamentoUnico', c.pagamentoUnico],
      ] as const
    )
      .filter(([, usa]) => usa)
      .map(([campo]) => [campo, 'Precisa da chave de API']),
  );

export interface PedidoLink {
  /** order_nsu: identificador do pedido no ERP (volta no webhook e no retorno) */
  nsu: string;
  itens: { descricao: string; centavos: number; quantidade: number }[];
  cliente?: { name: string; email?: string; phone_number?: string };
  webhookUrl?: string;
}

/** Corpo do POST /links (preço em centavos); as opções só vão com a chave de API */
export function corpoDoLink(c: ConfigInfinitePay, comChave: boolean, pedido: PedidoLink, agora = new Date()) {
  const opcoes = comChave
    ? {
        ...(c.parcelasSemJuros > 0 && { assured_installments: c.parcelasSemJuros }),
        ...(c.descontoPix > 0 && { discounts: { pix: c.descontoPix } }),
        ...(c.validadeMinutos > 0 && { valid_until: new Date(agora.getTime() + c.validadeMinutos * 60_000).toISOString() }),
        ...(c.pagamentoUnico && { single_payment: true }),
      }
    : {};
  return {
    handle: c.handle,
    order_nsu: pedido.nsu,
    items: pedido.itens.map((i) => ({ description: i.descricao.slice(0, 200), price: i.centavos, quantity: i.quantidade })),
    ...(c.redirectUrl && { redirect_url: c.redirectUrl }),
    ...(pedido.webhookUrl && { webhook_url: pedido.webhookUrl }),
    ...(c.enviarCliente && pedido.cliente && { customer: pedido.cliente }),
    ...(Object.keys(opcoes).length > 0 && { options: opcoes }),
  };
}

/** Cria o link na InfinitePay e devolve o endereço dele */
export async function criarLink(chave: string | null, corpo: ReturnType<typeof corpoDoLink>): Promise<string> {
  let r: Response;
  try {
    r = await fetch(`${urlBase()}/links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(chave && { 'x-api-key': chave }) },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ErroApi(502, 'Não foi possível falar com a InfinitePay agora. Confira a internet do servidor e tente de novo.', 'infinitepay_indisponivel');
  }
  const texto = await r.text();
  let dados: unknown = null;
  try {
    dados = texto ? JSON.parse(texto) : null;
  } catch {
    // resposta que não é JSON: vai como texto na mensagem de erro
  }
  if (!r.ok) throw erroDaInfinitePay(r.status, dados, texto);
  const url = urlDoLink(dados);
  if (!url) {
    const campos = dados && typeof dados === 'object' ? Object.keys(dados).join(', ') : '';
    throw new ErroApi(502, `A InfinitePay criou o link, mas a resposta veio sem o endereço dele${campos ? ` (campos: ${campos})` : ''}.`, 'infinitepay_resposta');
  }
  return url;
}

/** A documentação não diz o nome do campo com o endereço do link: os nomes prováveis primeiro, depois qualquer https:// */
function urlDoLink(d: unknown, nivel = 0): string | null {
  if (!d || typeof d !== 'object' || nivel > 2) return null;
  const o = d as Record<string, unknown>;
  const https = (v: unknown): v is string => typeof v === 'string' && /^https:\/\//.test(v);
  for (const k of ['url', 'link', 'checkout_url', 'payment_url', 'link_url']) if (https(o[k])) return o[k] as string;
  for (const v of Object.values(o)) if (https(v)) return v;
  for (const v of Object.values(o)) {
    const achado = urlDoLink(v, nivel + 1);
    if (achado) return achado;
  }
  return null;
}

function erroDaInfinitePay(status: number, dados: unknown, texto: string) {
  const bruto = (texto || '').toLowerCase();
  if (bruto.includes('external_checkout_not_enabled'))
    return new ErroApi(
      422,
      'O checkout integrado não está habilitado nesta conta InfinitePay. No app ou na conta web da InfinitePay, abra Configurações → Checkout e ligue "Habilitar checkout integrado". Confira também a InfiniteTag.',
      'infinitepay_checkout_desabilitado',
    );
  if (status === 403) return new ErroApi(422, 'A InfinitePay recusou a chave de API: a chave e a InfiniteTag são de contas diferentes, ou a chave foi excluída.', 'infinitepay_chave');
  if (status === 401) return new ErroApi(422, 'A InfinitePay recusou a chave de API. Confira se ela foi copiada inteira (começa com inchk_) e se não foi excluída.', 'infinitepay_chave');
  const o = dados && typeof dados === 'object' ? (dados as Record<string, unknown>) : {};
  const msg = ['message', 'error', 'erro', 'detail'].map((k) => o[k]).find((v): v is string => typeof v === 'string') ?? (texto && texto.length <= 200 ? texto : '');
  return new ErroApi(422, `A InfinitePay recusou o pedido (HTTP ${status})${msg ? `: ${msg}` : ''}.`, 'infinitepay_recusou');
}
