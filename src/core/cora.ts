import https from 'node:https';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { env } from '../config/env.js';
import { ErroApi, requisicaoInvalida } from './erros.js';

/*
 * Cora — Integração Direta (https://developers.cora.com.br/docs/integracao-direta).
 * Toda chamada usa mTLS (certificado + chave privada da conta) e, fora o /token, um Bearer token
 * obtido com client_credentials (vale 24 h; fica em cache aqui).
 */

export type AmbienteCora = 'stage' | 'producao';

const HOSTS: Record<AmbienteCora, string> = {
  stage: 'https://matls-clients.api.stage.cora.com.br',
  producao: 'https://matls-clients.api.cora.com.br',
};

export interface CredenciaisCora {
  ambiente: AmbienteCora;
  clientId: string;
  certificado: string;
  chavePrivada: string;
  /** Muda a cada troca de credencial (invalida o token em cache) */
  versao: string;
}

const base = (ambiente: AmbienteCora) => (env.CORA_URL || HOSTS[ambiente]).replace(/\/+$/, '');

type Resposta = { status: number; corpo: unknown };

function requisicao(c: CredenciaisCora, metodo: string, caminho: string, headers: Record<string, string>, corpo?: string): Promise<Resposta> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      `${base(c.ambiente)}${caminho}`,
      {
        method: metodo,
        cert: c.certificado,
        key: c.chavePrivada,
        headers: { accept: 'application/json', ...headers, ...(corpo !== undefined && { 'content-length': Buffer.byteLength(corpo) }) },
        timeout: 20_000,
      },
      (res) => {
        const partes: Buffer[] = [];
        res.on('data', (p: Buffer) => partes.push(p));
        res.on('end', () => {
          const texto = Buffer.concat(partes).toString('utf8');
          let json: unknown = texto;
          try {
            json = texto ? JSON.parse(texto) : null;
          } catch {
            // resposta não-JSON
          }
          resolve({ status: res.statusCode ?? 0, corpo: json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('a Cora não respondeu em 20 s')));
    req.on('error', (e) => reject(new ErroApi(502, `Falha de conexão com a Cora: ${e.message}`, 'cora_erro')));
    if (corpo !== undefined) req.write(corpo);
    req.end();
  });
}

/** Mensagem legível de um erro da Cora */
function erroCora(r: Resposta, acao: string) {
  const c = (r.corpo ?? {}) as Record<string, unknown>;
  const lista = Array.isArray(c.errors) ? (c.errors as Record<string, unknown>[]) : [];
  const detalhe =
    lista.map((e) => String(e.message ?? e.code ?? '')).filter(Boolean).join('; ') ||
    String(c.message ?? c.error_description ?? c.error ?? (typeof r.corpo === 'string' ? r.corpo.slice(0, 200) : ''));
  const dica = r.status === 401 ? ' — confira o client_id, o certificado e o ambiente (stage × produção)' : '';
  return new ErroApi(502, `${acao}: HTTP ${r.status}${detalhe ? ` (${detalhe})` : ''}${dica}`, 'cora_erro');
}

/** Confere o certificado (e se a chave privada é dele); devolve os dados para mostrar na tela */
export function analisarCertificado(certificado: string, chavePrivada?: string) {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certificado);
  } catch {
    throw requisicaoInvalida('O arquivo do certificado não é um certificado PEM válido', { certificado: 'Envie o certificate.pem da Cora' });
  }
  if (chavePrivada !== undefined) {
    let chave;
    try {
      chave = createPrivateKey(chavePrivada);
    } catch {
      throw requisicaoInvalida('O arquivo da chave privada não é válido', { chavePrivada: 'Envie o private-key.key da Cora' });
    }
    if (!cert.checkPrivateKey(chave))
      throw requisicaoInvalida('A chave privada não pertence a este certificado', { chavePrivada: 'A chave não corresponde ao certificado enviado' });
  }
  const cn = (s: string) => /CN=([^\n,]+)/.exec(s)?.[1]?.trim() ?? s.split('\n')[0];
  return { assunto: cn(cert.subject), emissor: cn(cert.issuer), validoAte: new Date(cert.validTo) };
}

const tokens = new Map<string, { token: string; expira: number }>();

export async function tokenCora(c: CredenciaisCora) {
  const chave = `${c.ambiente}:${c.clientId}:${c.versao}`;
  const salvo = tokens.get(chave);
  if (salvo && salvo.expira > Date.now()) return salvo.token;
  const corpo = new URLSearchParams({ grant_type: 'client_credentials', client_id: c.clientId }).toString();
  const r = await requisicao(c, 'POST', '/token', { 'content-type': 'application/x-www-form-urlencoded' }, corpo);
  const dados = r.corpo as { access_token?: string; expires_in?: number } | null;
  if (r.status !== 200 || !dados?.access_token) throw erroCora(r, 'A Cora recusou a autenticação');
  // Renova 5 min antes de vencer
  tokens.set(chave, { token: dados.access_token, expira: Date.now() + Math.max(60, (dados.expires_in ?? 3600) - 300) * 1000 });
  return dados.access_token;
}

/** Resposta da Cora ao emitir/consultar uma fatura (só os campos usados) */
export interface FaturaCora {
  id: string;
  status: 'DRAFT' | 'OPEN' | 'IN_PAYMENT' | 'LATE' | 'PAID' | 'CANCELLED' | 'INITIATED' | 'RECURRENCE_DRAFT';
  /** Centavos pagos (0 enquanto não pago) */
  total_paid?: number;
  /** Data do pagamento no banco */
  occurrence_date?: string | null;
  payment_options?: { bank_slip?: { url?: string; digitable?: string; barcode?: string } };
  pix?: { emv?: string } | null;
}

/** POST /v2/invoices — boleto registrado (com Pix). Valores em centavos. */
export async function emitirFaturaCora(c: CredenciaisCora, corpo: unknown, idempotencia: string) {
  const r = await chamar(c, 'POST', '/v2/invoices', corpo, idempotencia);
  if (r.status !== 200 && r.status !== 201) throw erroCora(r, 'A Cora não emitiu o boleto');
  return r.corpo as FaturaCora;
}

/** Situação da cobrança a partir do status da Cora (rascunho e em pagamento contam como em aberto) */
export const situacaoDaFatura = (s: FaturaCora['status']) =>
  s === 'PAID' ? 'pago' : s === 'LATE' ? 'atrasado' : s === 'CANCELLED' ? 'cancelado' : 'aberto';

/** Chamada autenticada (mTLS + Bearer) */
async function chamar(c: CredenciaisCora, metodo: string, caminho: string, corpo?: unknown, idempotencia?: string) {
  const token = await tokenCora(c);
  return requisicao(
    c,
    metodo,
    caminho,
    {
      authorization: `Bearer ${token}`,
      ...(corpo !== undefined && { 'content-type': 'application/json' }),
      ...(idempotencia && { 'idempotency-key': idempotencia }),
    },
    corpo === undefined ? undefined : JSON.stringify(corpo),
  );
}

/** GET /v2/invoices/{id} — situação atual do boleto (fonte da verdade; o webhook só avisa que mudou) */
export async function consultarFaturaCora(c: CredenciaisCora, id: string) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw requisicaoInvalida('Identificador de boleto inválido');
  const r = await chamar(c, 'GET', `/v2/invoices/${id}`);
  if (r.status !== 200) throw erroCora(r, 'A Cora não devolveu o boleto');
  return r.corpo as FaturaCora;
}

/**
 * Só stage: simula o pagamento do boleto (POST /v2/invoices/pay). A Cora pode recusar com REC-0007
 * se a conta que paga for a mesma que emitiu.
 */
export async function pagarFaturaStageCora(c: CredenciaisCora, id: string, idempotencia: string) {
  if (c.ambiente !== 'stage') throw requisicaoInvalida('A simulação de pagamento só existe no ambiente stage da Cora');
  const r = await chamar(c, 'POST', '/v2/invoices/pay', { id }, idempotencia);
  if (r.status === 200 || r.status === 201) return;
  const texto = JSON.stringify(r.corpo ?? '');
  if (texto.includes('REC-0007'))
    throw new ErroApi(
      409,
      'A Cora não deixa a própria conta que emitiu pagar o boleto (REC-0007). Pague-o com a conta secundária de teste no app da Cora.',
      'cora_autopagamento',
    );
  throw erroCora(r, 'A Cora não simulou o pagamento');
}

export interface EndpointCora {
  id: string;
  url: string;
  resource: string;
  trigger: string;
  active?: boolean;
}

/** Webhooks: a Cora chama `url` a cada evento do recurso (aqui, invoice com qualquer gatilho) */
export async function cadastrarWebhookCora(c: CredenciaisCora, url: string, idempotencia: string) {
  const r = await chamar(c, 'POST', '/endpoints', { url, resource: 'invoice', trigger: '*' }, idempotencia);
  if (r.status !== 200 && r.status !== 201) throw erroCora(r, 'A Cora não cadastrou o webhook');
  return r.corpo as EndpointCora;
}

export async function listarWebhooksCora(c: CredenciaisCora) {
  const r = await chamar(c, 'GET', '/endpoints');
  if (r.status !== 200) throw erroCora(r, 'A Cora não listou os webhooks');
  return Array.isArray(r.corpo) ? (r.corpo as EndpointCora[]) : [];
}

export async function excluirWebhookCora(c: CredenciaisCora, id: string) {
  const r = await chamar(c, 'DELETE', `/endpoints/${encodeURIComponent(id)}`);
  // Já removido na Cora também serve
  if (r.status !== 200 && r.status !== 204 && r.status !== 404) throw erroCora(r, 'A Cora não removeu o webhook');
}
