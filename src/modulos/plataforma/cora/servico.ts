import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { comPlataforma, type Trx } from '../../../db/contexto.js';
import type { SituacaoCobranca } from '../../../db/esquema.js';
import { env } from '../../../config/env.js';
import { cifrar, decifrar } from '../../../core/cifra.js';
import {
  analisarCertificado,
  cadastrarWebhookCora,
  consultarFaturaCora,
  emitirFaturaCora,
  excluirWebhookCora,
  pagarFaturaStageCora,
  situacaoDaFatura,
  tokenCora,
  type CredenciaisCora,
} from '../../../core/cora.js';
import { ErroApi, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData, zTexto } from '../../../core/http.js';

/* =========================== Credenciais =========================== */

export const zCora = z.object({
  ambiente: z.enum(['stage', 'producao'], { error: 'Escolha o ambiente' }),
  clientId: z.string({ error: 'Campo obrigatório' }).trim().min(1, 'Campo obrigatório').max(200),
  /** PEM do certificate.pem; ausente = mantém o atual */
  certificado: z.string().trim().max(20_000).optional(),
  /** PEM do private-key.key; ausente = mantém a atual */
  chavePrivada: z.string().trim().max(20_000).optional(),
  multaPercentual: z.coerce.number().min(0).max(100).default(2),
  jurosMensal: z.coerce.number().min(0).max(100).default(1),
});

const naoConfigurada = () => new ErroApi(503, 'A integração com a Cora não está configurada (Ferramentas → Integração Cora).', 'cora_nao_configurada');

/** Situação para a tela: nunca devolve a chave privada */
export async function statusCora(trx: Trx) {
  const c = await trx.selectFrom('integracaoCora').selectAll().executeTakeFirst();
  if (!c) return { configurado: false as const };
  const info = analisarCertificado(c.certificado);
  return {
    configurado: true as const,
    ambiente: c.ambiente,
    clientId: c.clientId,
    certificado: { assunto: info.assunto, emissor: info.emissor, validoAte: info.validoAte.toISOString() },
    multaPercentual: Number(c.multaPercentual),
    jurosMensal: Number(c.jurosMensal),
    atualizadoEm: c.atualizadoEm,
    webhook: {
      ativo: !!c.webhookEndpointId,
      /** URL cadastrada, com o segredo escondido */
      url: c.webhookUrl ? c.webhookUrl.replace(/[^/]+$/, '••••••') : '',
      /** A API sabe o próprio endereço público (API_URL_PUBLICA)? Sem ele não dá para ativar */
      urlPublica: env.API_URL_PUBLICA,
    },
  };
}

/** Credenciais prontas para chamar a Cora (com a chave aberta só em memória) */
export async function credenciaisCora(trx: Trx): Promise<CredenciaisCora & { multaPercentual: number; jurosMensal: number }> {
  const c = await trx.selectFrom('integracaoCora').selectAll().executeTakeFirst();
  if (!c) throw naoConfigurada();
  return {
    ambiente: c.ambiente,
    clientId: c.clientId,
    certificado: c.certificado,
    chavePrivada: decifrar(c.chavePrivadaCifrada),
    versao: c.atualizadoEm.toISOString(),
    multaPercentual: Number(c.multaPercentual),
    jurosMensal: Number(c.jurosMensal),
  };
}

/** Log da troca de credenciais sem nenhum segredo (a tabela não tem o log automático) */
async function registrarLog(trx: Trx, usuarioId: string, acao: 'inclusao' | 'alteracao' | 'exclusao', depois: Record<string, unknown> | null) {
  const u = await trx.selectFrom('usuariosPlataforma').select(['nome', 'usuario']).where('id', '=', usuarioId).executeTakeFirst();
  await trx
    .insertInto('logs')
    .values({
      escopo: 'plataforma',
      tenantId: null,
      usuarioId,
      usuarioNome: u?.nome ?? '',
      usuarioLogin: u?.usuario ?? '',
      acao,
      entidade: 'integracao_cora',
      registroId: '1',
      registroDescricao: 'Integração Cora',
      depois: depois && JSON.stringify(depois),
    })
    .execute();
}

export async function salvarCora(trx: Trx, usuarioId: string, d: z.infer<typeof zCora>) {
  const atual = await trx.selectFrom('integracaoCora').selectAll().executeTakeFirst();
  if (!atual && (!d.certificado || !d.chavePrivada))
    throw requisicaoInvalida('Envie o certificado e a chave privada', {
      ...(!d.certificado && { certificado: 'Envie o certificate.pem' }),
      ...(!d.chavePrivada && { chavePrivada: 'Envie o private-key.key' }),
    });

  const certificado = d.certificado || atual!.certificado;
  // Certificado ou chave novos: o par precisa combinar (com a parte que ficou)
  const chave = d.chavePrivada ?? (d.certificado ? decifrar(atual!.chavePrivadaCifrada) : undefined);
  const info = analisarCertificado(certificado, chave);

  const valores = {
    ambiente: d.ambiente,
    clientId: d.clientId,
    certificado,
    chavePrivadaCifrada: d.chavePrivada ? cifrar(d.chavePrivada) : atual!.chavePrivadaCifrada,
    certificadoValidade: info.validoAte,
    multaPercentual: d.multaPercentual,
    jurosMensal: d.jurosMensal,
    atualizadoEm: new Date(),
    atualizadoPor: usuarioId,
  };
  if (atual) await trx.updateTable('integracaoCora').set(valores).where('id', '=', 1).execute();
  else await trx.insertInto('integracaoCora').values({ id: 1, ...valores }).execute();

  await registrarLog(trx, usuarioId, atual ? 'alteracao' : 'inclusao', {
    ambiente: d.ambiente,
    client_id: d.clientId,
    multa_percentual: d.multaPercentual,
    juros_mensal: d.jurosMensal,
    ...(d.certificado && { certificado: `enviado (${info.assunto}, válido até ${info.validoAte.toLocaleDateString('pt-BR')})` }),
    ...(d.chavePrivada && { chave_privada: 'enviada' }),
  });
  return statusCora(trx);
}

export async function excluirCora(trx: Trx, usuarioId: string) {
  const r = await trx.deleteFrom('integracaoCora').where('id', '=', 1).executeTakeFirst();
  if (!r.numDeletedRows) throw naoConfigurada();
  await registrarLog(trx, usuarioId, 'exclusao', null);
}

/** Pede um token à Cora com as credenciais salvas */
export const testarCora = async (c: CredenciaisCora) => {
  await tokenCora(c);
  return { ok: true };
};

/* =========================== Cobranças =========================== */

export const zNovaCobranca = z.object({
  vencimento: zData,
  valor: z.coerce.number({ error: 'Valor inválido' }).min(5, 'O boleto precisa ser de pelo menos R$ 5,00').max(9_999_999),
  descricao: zTexto(100),
});

const hojeNoBrasil = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

const paraCobranca = (c: {
  id: string;
  codigo: string;
  descricao: string;
  valor: string;
  vencimento: string;
  situacao: string;
  urlBoleto: string;
  linhaDigitavel: string;
  pixCopiaCola: string;
  ambiente: string;
  criadoEm: Date;
  valorPago?: string | null;
  pagoEm?: string | null;
}) => ({ ...c, codigo: Number(c.codigo), valor: Number(c.valor), valorPago: c.valorPago == null ? null : Number(c.valorPago), pagoEm: c.pagoEm ?? null });

export async function listarCobrancas(trx: Trx, tenantId: string) {
  const lista = await trx
    .selectFrom('cobrancas')
    .select(['id', 'codigo', 'descricao', 'valor', 'vencimento', 'situacao', 'urlBoleto', 'linhaDigitavel', 'pixCopiaCola', 'ambiente', 'criadoEm', 'valorPago', 'pagoEm'])
    .where('tenantId', '=', tenantId)
    .orderBy('vencimento', 'desc')
    .execute();
  return lista.map(paraCobranca);
}

/** O que a Cora precisa do cliente, já conferido (o erro aponta o que falta no cadastro) */
async function dadosParaBoleto(trx: Trx, tenantId: string) {
  const t = await trx
    .selectFrom('tenants as t')
    .leftJoin('contratos as c', 'c.tenantId', 't.id')
    .leftJoin('produtos as p', 'p.id', 'c.produtoId')
    .leftJoin('planos as pl', 'pl.id', 'c.planoId')
    .select([
      't.id', 't.tipoPessoa', 't.documento', 't.nome', 't.razaoSocial', 't.email',
      't.cep', 't.logradouro', 't.numero', 't.complemento', 't.bairro', 't.cidade', 't.uf',
      'c.id as contratoId', 'p.nome as produto', 'pl.nome as plano',
    ])
    .where('t.id', '=', tenantId)
    .orderBy('c.dataInicio', 'desc')
    .executeTakeFirst();
  if (!t) throw naoEncontrado('Cliente não encontrado');
  const faltando = (
    [
      ['CEP', t.cep],
      ['logradouro', t.logradouro],
      ['número', t.numero],
      ['bairro', t.bairro],
      ['cidade', t.cidade],
      ['UF', t.uf],
    ] as const
  )
    .filter(([, v]) => !v?.trim())
    .map(([n]) => n);
  if (faltando.length) throw requisicaoInvalida(`Para emitir o boleto, complete o endereço do cliente: ${faltando.join(', ')}.`);
  if (!t.email) throw requisicaoInvalida('Para emitir o boleto, informe o e-mail do cliente.');
  return t;
}

/**
 * Emite o boleto na Cora e registra a cobrança. A chamada à Cora acontece fora de transação
 * (a Idempotency-Key = id da cobrança evita boleto duplicado se a gravação precisar ser repetida).
 */
export async function emitirCobranca(
  comPlataformaFn: <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>,
  tenantId: string,
  d: z.infer<typeof zNovaCobranca>,
) {
  if (d.vencimento < hojeNoBrasil()) throw requisicaoInvalida('O vencimento não pode ser anterior a hoje', { vencimento: 'Escolha hoje ou uma data futura' });
  const { cred, t } = await comPlataformaFn(async (trx) => ({ cred: await credenciaisCora(trx), t: await dadosParaBoleto(trx, tenantId) }));

  const id = randomUUID();
  const descricao = (d.descricao || [t.produto, t.plano && `plano ${t.plano}`].filter(Boolean).join(' · ') || 'Mensalidade').slice(0, 100);
  const fatura = await emitirFaturaCora(
    cred,
    {
      code: id,
      customer: {
        name: (t.razaoSocial || t.nome).slice(0, 60),
        email: t.email,
        document: { identity: t.documento.replace(/\D/g, ''), type: t.tipoPessoa === 'juridica' ? 'CNPJ' : 'CPF' },
        address: {
          street: t.logradouro,
          number: t.numero,
          district: t.bairro,
          city: t.cidade,
          state: t.uf,
          complement: t.complemento || 'N/A',
          zip_code: t.cep.replace(/\D/g, ''),
        },
      },
      services: [{ name: 'Mensalidade', description: descricao, amount: Math.round(d.valor * 100) }],
      payment_terms: {
        due_date: d.vencimento,
        ...(cred.multaPercentual > 0 && { fine: { rate: cred.multaPercentual } }),
        ...(cred.jurosMensal > 0 && { interest: { rate: cred.jurosMensal } }),
      },
      notification: {
        name: t.razaoSocial || t.nome,
        channels: [{ channel: 'EMAIL', contact: t.email, rules: ['NOTIFY_TWO_DAYS_BEFORE_DUE_DATE', 'NOTIFY_WHEN_PAID'] }],
      },
      payment_forms: ['BANK_SLIP', 'PIX'],
    },
    id,
  );

  const boleto = fatura.payment_options?.bank_slip;
  return comPlataformaFn(async (trx) => {
    const c = await trx
      .insertInto('cobrancas')
      .values({
        id,
        tenantId,
        contratoId: t.contratoId,
        gatewayId: fatura.id,
        ambiente: cred.ambiente,
        descricao,
        valor: d.valor,
        vencimento: d.vencimento,
        situacao: situacaoDaFatura(fatura.status),
        urlBoleto: boleto?.url ?? '',
        linhaDigitavel: boleto?.digitable ?? '',
        pixCopiaCola: fatura.pix?.emv ?? '',
      })
      .returning(['id', 'codigo', 'descricao', 'valor', 'vencimento', 'situacao', 'urlBoleto', 'linhaDigitavel', 'pixCopiaCola', 'ambiente', 'criadoEm'])
      .executeTakeFirstOrThrow();
    return paraCobranca(c);
  });
}

/* =========================== Webhook (situação dos boletos) =========================== */

/**
 * Cadastra na Cora o webhook de boletos (invoice, qualquer gatilho) apontando para
 * <API_URL_PUBLICA>/api/webhooks/cora/<segredo>. Um segredo novo a cada ativação; o endpoint anterior é removido.
 */
export async function ativarWebhook(usuarioId: string) {
  if (!env.API_URL_PUBLICA)
    throw new ErroApi(503, 'Defina API_URL_PUBLICA no .env da API (o endereço público pelo qual a Cora alcança a API) e reinicie a API.', 'url_publica_ausente');
  const { cred, anterior } = await comPlataforma(usuarioId, async (trx) => ({
    cred: await credenciaisCora(trx),
    anterior: (await trx.selectFrom('integracaoCora').select('webhookEndpointId').executeTakeFirst())?.webhookEndpointId,
  }));
  if (anterior) await excluirWebhookCora(cred, anterior);
  const segredo = randomBytes(24).toString('base64url');
  const url = `${env.API_URL_PUBLICA}/api/webhooks/cora/${segredo}`;
  const endpoint = await cadastrarWebhookCora(cred, url, randomUUID());
  return comPlataforma(usuarioId, async (trx) => {
    await trx.updateTable('integracaoCora').set({ webhookSegredo: segredo, webhookEndpointId: endpoint.id, webhookUrl: url }).where('id', '=', 1).execute();
    await registrarLog(trx, usuarioId, 'alteracao', { webhook: `ativado (${env.API_URL_PUBLICA}/api/webhooks/cora/…)` });
    return statusCora(trx);
  });
}

export async function desativarWebhook(usuarioId: string) {
  const { cred, endpointId } = await comPlataforma(usuarioId, async (trx) => ({
    cred: await credenciaisCora(trx),
    endpointId: (await trx.selectFrom('integracaoCora').select('webhookEndpointId').executeTakeFirst())?.webhookEndpointId,
  }));
  if (endpointId) await excluirWebhookCora(cred, endpointId);
  return comPlataforma(usuarioId, async (trx) => {
    await trx.updateTable('integracaoCora').set({ webhookSegredo: null, webhookEndpointId: null, webhookUrl: null }).where('id', '=', 1).execute();
    await registrarLog(trx, usuarioId, 'alteracao', { webhook: 'desativado' });
    return statusCora(trx);
  });
}

/** Última consulta de cada boleto na Cora (evita perguntar de novo a cada abertura de tela) */
const ultimaConsulta = new Map<string, number>();

/**
 * Busca o boleto na Cora e grava a situação, o valor e a data do pagamento — só se algo mudou
 * (consulta sem mudança não vira "alteração" no log). Devolve o status da Cora.
 */
async function atualizarPelaCora(cred: CredenciaisCora, gatewayId: string) {
  const f = await consultarFaturaCora(cred, gatewayId);
  ultimaConsulta.set(gatewayId, Date.now());
  const pago = f.status === 'PAID';
  const novo = {
    situacao: situacaoDaFatura(f.status) as SituacaoCobranca,
    valorPago: pago ? (f.total_paid ?? 0) / 100 : null,
    pagoEm: pago && f.occurrence_date ? f.occurrence_date.slice(0, 10) : null,
  };
  await comPlataforma(undefined, async (trx) => {
    const atual = await trx
      .selectFrom('cobrancas')
      .select(['situacao', 'valorPago', 'pagoEm'])
      .where('gateway', '=', 'cora')
      .where('gatewayId', '=', gatewayId)
      .executeTakeFirst();
    if (!atual) return;
    const mudou =
      atual.situacao !== novo.situacao ||
      (atual.valorPago == null ? null : Number(atual.valorPago)) !== novo.valorPago ||
      (atual.pagoEm ?? null) !== novo.pagoEm;
    if (!mudou) return;
    await trx
      .updateTable('cobrancas')
      .set({ ...novo, consultadoEm: new Date() })
      .where('gateway', '=', 'cora')
      .where('gatewayId', '=', gatewayId)
      .execute();
  });
  return f.status;
}

/**
 * Lista do ERP: confere na Cora os boletos pendentes da empresa (no máximo 1 vez por minuto cada),
 * para o cliente ver o pagamento mesmo sem webhook. Falha na Cora não impede a listagem.
 */
export async function atualizarPendentesDoTenant(tenantId: string) {
  try {
    const { cred, pendentes } = await comPlataforma(undefined, async (trx) => {
      const c = await trx.selectFrom('integracaoCora').select('id').executeTakeFirst();
      if (!c) return { cred: null, pendentes: [] };
      return {
        cred: await credenciaisCora(trx),
        pendentes: await trx
          .selectFrom('cobrancas')
          .select(['gatewayId', 'ambiente'])
          .where('tenantId', '=', tenantId)
          .where('gateway', '=', 'cora')
          .where('situacao', 'in', ['aberto', 'atrasado'])
          .execute(),
      };
    });
    if (!cred) return;
    const agora = Date.now();
    for (const p of pendentes)
      if (p.ambiente === cred.ambiente && agora - (ultimaConsulta.get(p.gatewayId) ?? 0) > 60_000) await atualizarPelaCora(cred, p.gatewayId);
  } catch (e) {
    console.warn('Não foi possível conferir os boletos na Cora:', e instanceof Error ? e.message : e);
  }
}

/** "Atualizar situação" na tela do cliente: consulta na Cora os boletos em aberto ou atrasados */
export async function atualizarCobrancasDoCliente(comPlataformaFn: <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>, tenantId: string) {
  const { cred, pendentes } = await comPlataformaFn(async (trx) => ({
    cred: await credenciaisCora(trx),
    pendentes: await trx
      .selectFrom('cobrancas')
      .select(['gatewayId', 'ambiente'])
      .where('tenantId', '=', tenantId)
      .where('gateway', '=', 'cora')
      .where('situacao', 'in', ['aberto', 'atrasado'])
      .execute(),
  }));
  // Só os do ambiente das credenciais atuais (stage × produção)
  for (const c of pendentes.filter((p) => p.ambiente === cred.ambiente)) await atualizarPelaCora(cred, c.gatewayId);
  return comPlataformaFn((trx) => listarCobrancas(trx, tenantId));
}

const mesmoTexto = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Aviso da Cora (POST sem corpo; o evento e o boleto vêm nos cabeçalhos). Não confia no aviso:
 * confere o segredo da URL e consulta o boleto na Cora antes de gravar.
 * Devolve false se o segredo não confere (a rota responde 404, como se não existisse).
 */
export async function receberWebhookCora(segredo: string, resourceId: string | undefined, evento: string | undefined) {
  const cfg = await comPlataforma(undefined, (trx) => trx.selectFrom('integracaoCora').select('webhookSegredo').executeTakeFirst());
  if (!cfg?.webhookSegredo || !mesmoTexto(segredo, cfg.webhookSegredo)) return false;
  if (!resourceId?.startsWith('inv_') || (evento && !evento.startsWith('invoice.'))) return true; // não é de boleto: ignora
  const cobranca = await comPlataforma(undefined, (trx) =>
    trx.selectFrom('cobrancas').select('id').where('gateway', '=', 'cora').where('gatewayId', '=', resourceId).executeTakeFirst(),
  );
  if (!cobranca) return true; // boleto emitido fora do sistema
  const cred = await comPlataforma(undefined, credenciaisCora);
  await atualizarPelaCora(cred, resourceId);
  return true;
}

/**
 * Teste (só stage): simula o pagamento de uma cobrança na Cora e já atualiza a situação.
 * `acharCobranca` roda no contexto de quem chamou (plataforma ou o próprio tenant), para o RLS valer.
 */
export async function simularPagamentoStage(
  acharCobranca: () => Promise<{ gatewayId: string; ambiente: string; situacao: string } | undefined>,
) {
  const c = await acharCobranca();
  if (!c) throw naoEncontrado('Cobrança não encontrada');
  if (c.ambiente !== 'stage') throw requisicaoInvalida('Só boletos de teste (stage) podem ter o pagamento simulado');
  if (c.situacao === 'pago' || c.situacao === 'cancelado') throw requisicaoInvalida('Este boleto já está pago ou cancelado');
  const cred = await comPlataforma(undefined, credenciaisCora);
  if (cred.ambiente !== 'stage') throw requisicaoInvalida('As credenciais atuais da Cora são de produção: a simulação só funciona em stage');
  await pagarFaturaStageCora(cred, c.gatewayId, randomUUID());
  // A Cora devolve "em pagamento" (IN_PAYMENT) e liquida alguns segundos depois: confere até ~10 s
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    if ((await atualizarPelaCora(cred, c.gatewayId)) === 'PAID') return { liquidado: true };
  }
  return { liquidado: false };
}

/**
 * Janela do Pix (aberta aguardando o pagamento): consulta a Cora no máximo a cada 4 s por boleto e
 * devolve a situação atual. `acharCobranca` roda no contexto de quem chamou (plataforma ou o tenant).
 */
export async function situacaoAtual(
  acharCobranca: () => Promise<{ gatewayId: string; ambiente: string; situacao: SituacaoCobranca } | undefined>,
  reler: () => Promise<{ situacao: SituacaoCobranca; valorPago: string | null; pagoEm: string | null } | undefined>,
) {
  const c = await acharCobranca();
  if (!c) throw naoEncontrado('Cobrança não encontrada');
  if (c.situacao === 'aberto' || c.situacao === 'atrasado') {
    const cred = await comPlataforma(undefined, credenciaisCora);
    if (cred.ambiente === c.ambiente && Date.now() - (ultimaConsulta.get(c.gatewayId) ?? 0) > 4000) await atualizarPelaCora(cred, c.gatewayId);
  }
  const r = await reler();
  if (!r) throw naoEncontrado('Cobrança não encontrada');
  return { situacao: r.situacao, valorPago: r.valorPago == null ? null : Number(r.valorPago), pagoEm: r.pagoEm };
}
