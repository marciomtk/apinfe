import { Router } from 'express';
import { conferirMunicipio } from '../../municipios.js';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { naoAutenticado, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zData, zEmail, zObrigatorio, zTexto } from '../../../core/http.js';
import { assumirUsuario, comPlataforma, type Trx } from '../../../db/contexto.js';
import { pngLivre, pngQuadrado } from '../../../core/imagens.js';
import { limparHtml } from '../../../core/ia.js';

/**
 * /api/empresa — "Configurar dados da empresa" no ERP: a empresa do usuário logado.
 * Todos leem; só o administrador altera. CPF/CNPJ e tipo de pessoa identificam o contrato: só a revenda muda.
 * A tabela tenants só aceita gravação da plataforma (RLS); a rota grava nesse contexto, mas apenas o tenant
 * do token, e assume o usuário do ERP para o log mostrar quem alterou.
 */
export const empresaRotas = Router();

/** /api/cnaes — lista completa das subclasses (≈1.300 itens; o front busca localmente) */
export const cnaesRotas = Router();

let cacheCnaes: { codigo: string; descricao: string }[] | null = null;

cnaesRotas.get('/', async (req, res) => {
  cacheCnaes ??= await noTenant(req, (trx) => trx.selectFrom('cnaes').select(['codigo', 'descricao']).orderBy('codigo').execute());
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.json(cacheCnaes);
});

const lerEmpresa = async (trx: Trx, tenantId: string) => {
  const t = await trx
    .selectFrom('tenants as t')
    .leftJoin('cnaes as c', 'c.codigo', 't.cnae')
    .select([
      't.tipoPessoa', 't.documento', 't.razaoSocial', 't.nome', 't.inscricaoEstadual', 't.email', 't.telefone',
      't.cep', 't.logradouro', 't.numero', 't.complemento', 't.bairro', 't.cidade', 't.cidadeIbge', 't.uf',
      't.cnae', 'c.descricao as cnaeDescricao', 't.dataFundacao', 't.regime', 't.optanteMei', 't.vendeProduto', 't.vendeServico', 't.vendeGourmet', 't.osCampos', 't.habilitarFrota', 't.osChecklist', 't.osChecklistMoto', 't.osTermos',
    ])
    .where('t.id', '=', tenantId)
    .executeTakeFirstOrThrow();
  return {
    tipoPessoa: t.tipoPessoa,
    documento: t.documento,
    razaoSocial: t.razaoSocial,
    nomeFantasia: t.nome,
    inscricaoEstadual: t.inscricaoEstadual,
    cnae: t.cnae ? { codigo: t.cnae, descricao: t.cnaeDescricao ?? '' } : null,
    dataFundacao: t.dataFundacao,
    regime: t.regime,
    optanteMei: t.optanteMei,
    vendeProduto: t.vendeProduto,
    vendeServico: t.vendeServico,
    vendeGourmet: t.vendeGourmet,
    osCampos: t.osCampos ?? [],
    habilitarFrota: t.habilitarFrota,
    osChecklist: t.osChecklist ?? [],
    osChecklistMoto: t.osChecklistMoto ?? [],
    osTermos: t.osTermos ?? '',
    endereco: { cep: t.cep, logradouro: t.logradouro, numero: t.numero, complemento: t.complemento, bairro: t.bairro, cidade: t.cidade, cidadeIbge: t.cidadeIbge, uf: t.uf },
    telefone: t.telefone,
    email: t.email,
  };
};

// GET /api/empresa → dados da empresa logada
empresaRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, (trx) => lerEmpresa(trx, req.usuario!.escopo === 'tenant' ? req.usuario!.tenantId : '')));
});

/** Termos da OS: só parágrafo, quebra, negrito e listas, sem atributos; texto vazio vira '' */
export function limparTermos(html: string): string {
  const limpo = limparHtml(html)
    .replace(/<(\/?)b>/gi, '<$1strong>')
    .replace(/<\/?([a-z0-9]+)[^>]*>/gi, (tag, nome: string) => {
      const n = nome.toLowerCase();
      if (!['p', 'br', 'strong', 'ul', 'ol', 'li'].includes(n)) return '';
      return tag.startsWith('</') ? `</${n}>` : `<${n}>`;
    });
  return limpo.replace(/<[^>]*>|&nbsp;/g, '').trim() ? limpo : '';
}

const zEmpresa = z
  .object({
    razaoSocial: zTexto(200),
    nomeFantasia: zObrigatorio(200),
    inscricaoEstadual: zTexto(30),
    cnae: z.string({ error: 'Campo obrigatório' }).regex(/^\d{4}-\d\/\d{2}$/, 'Escolha o CNAE da lista'),
    dataFundacao: zData,
    regime: z.enum(['simples', 'simples_excesso', 'normal'], { error: 'Escolha o regime de tributação' }),
    optanteMei: z.boolean().default(false),
    vendeProduto: z.boolean().default(false),
    vendeServico: z.boolean().default(false),
    /** Restaurante, lanchonete, delivery… (tom de cardápio nas descrições do Agente Rino-I.A) */
    vendeGourmet: z.boolean().default(false),
    /** Campos personalizados da OS (até 10) */
    osCampos: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(40),
            rotulo: zObrigatorio(40),
            tipo: z.enum(['texto', 'numero']),
            usarMascara: z.boolean().default(false),
            mascara: z.string().trim().max(40).default(''),
          })
          .refine((c) => !c.usarMascara || /[9A*]/.test(c.mascara), { message: 'Informe a máscara (use 9, A ou *)', path: ['mascara'] }),
      )
      .max(10, 'Use no máximo 10 campos personalizados')
      .default([]),
    /** Frota de veículos no cadastro do cliente (só vale para quem vende serviço) */
    habilitarFrota: z.boolean().default(false),
    /** Itens do checklist do veículo (impresso pela OS); sem a lista, mantém a gravada */
    osChecklist: z.array(z.string().trim().min(1).max(60)).max(80, 'Use no máximo 80 itens no checklist').optional(),
    /** Itens do checklist da moto; sem a lista, mantém a gravada */
    osChecklistMoto: z.array(z.string().trim().min(1).max(60)).max(80, 'Use no máximo 80 itens no checklist').optional(),
    /** Termos e garantia impressos na OS (HTML com negrito e listas); sem o campo, mantém o gravado */
    osTermos: z.string().max(20_000, 'Texto grande demais').optional(),
    endereco: z.object({
      cep: z.string().transform((v) => v.replace(/\D/g, '')).pipe(z.string().length(8, 'CEP inválido')),
      logradouro: zObrigatorio(200),
      numero: zObrigatorio(20),
      complemento: zTexto(100),
      bairro: zObrigatorio(100),
      cidade: zTexto(100),
      /** Obrigatório: é o cMun do emitente na NF-e/NFC-e */
      cidadeIbge: z.coerce.number({ error: 'Escolha a cidade da lista' }).int(),
      uf: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'UF inválida'),
    }),
    telefone: z.string().trim().refine((v) => v.replace(/\D/g, '').length >= 10, 'Informe o telefone com DDD'),
    email: zEmail,
  })
  .refine((d) => d.vendeProduto || d.vendeServico || d.vendeGourmet, { message: 'Selecione ao menos uma opção', path: ['vende'] });

// PUT /api/empresa → só o administrador da empresa
empresaRotas.put('/', exigirAdministrador, async (req, res) => {
  const d = validar(zEmpresa, req.body);
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw naoAutenticado();
  const resultado = await comPlataforma(undefined, async (trx) => {
    const cnae = await trx.selectFrom('cnaes').select('codigo').where('codigo', '=', d.cnae).executeTakeFirst();
    if (!cnae) throw requisicaoInvalida('CNAE não encontrado', { cnae: 'Escolha o CNAE da lista' });
    const atual = await trx.selectFrom('tenants').select('tipoPessoa').where('id', '=', u.tenantId).executeTakeFirstOrThrow();
    if (atual.tipoPessoa === 'juridica' && !d.razaoSocial) throw requisicaoInvalida('Informe a razão social', { razaoSocial: 'Campo obrigatório' });
    const municipio = (await conferirMunicipio(trx, d.endereco.cidadeIbge))!;
    // O log mostra o usuário do ERP, no escopo da empresa
    await assumirUsuario(trx, u.id, u.tenantId);
    await trx
      .updateTable('tenants')
      .set({
        razaoSocial: d.razaoSocial,
        nome: d.nomeFantasia,
        inscricaoEstadual: d.inscricaoEstadual,
        cnae: d.cnae,
        dataFundacao: d.dataFundacao,
        regime: d.regime,
        optanteMei: d.optanteMei,
        vendeProduto: d.vendeProduto,
        vendeServico: d.vendeServico,
        vendeGourmet: d.vendeGourmet,
        habilitarFrota: d.vendeServico && d.habilitarFrota,
        ...(d.osChecklist ? { osChecklist: JSON.stringify([...new Set(d.osChecklist)]) } : {}),
        ...(d.osTermos !== undefined ? { osTermos: limparTermos(d.osTermos) } : {}),
        ...(d.osChecklistMoto ? { osChecklistMoto: JSON.stringify([...new Set(d.osChecklistMoto)]) } : {}),
        osCampos: JSON.stringify(d.osCampos.map((c) => ({ ...c, mascara: c.usarMascara ? c.mascara : '' }))),
        cep: d.endereco.cep,
        logradouro: d.endereco.logradouro,
        numero: d.endereco.numero,
        complemento: d.endereco.complemento,
        bairro: d.endereco.bairro,
        cidade: municipio.nome,
        cidadeIbge: municipio.codigo,
        uf: municipio.uf,
        telefone: d.telefone,
        email: d.email,
      })
      .where('id', '=', u.tenantId)
      .execute();
    return lerEmpresa(trx, u.tenantId);
  });
  res.json(resultado);
});

/* ---------- Marca da empresa (logo na barra superior) ---------- */

/** Log da troca da marca sem a imagem (a tabela não tem o log automático) */
async function logMarca(trx: Trx, usuarioId: string, tenantId: string, acao: 'alteracao' | 'exclusao', qual: 'Marca da empresa' | 'Logo da etiqueta' = 'Marca da empresa') {
  const u = await trx.selectFrom('usuarios').select(['nome', 'usuario']).where('id', '=', usuarioId).executeTakeFirst();
  await trx
    .insertInto('logs')
    .values({
      escopo: 'erp',
      tenantId,
      usuarioId,
      usuarioNome: u?.nome ?? '',
      usuarioLogin: u?.usuario ?? '',
      acao,
      entidade: 'empresas_marca',
      registroId: tenantId,
      registroDescricao: qual,
      depois: acao === 'alteracao' ? JSON.stringify(qual === 'Marca da empresa' ? { marca: 'alterada' } : { logoEtiqueta: 'alterada' }) : null,
    })
    .execute();
}

// GET /api/empresa/marca → { imagem: data URL | null, atualizadoEm }
empresaRotas.get('/marca', async (req, res) => {
  const m = await noTenant(req, (trx) => trx.selectFrom('empresasMarca').select(['imagem', 'tipo', 'atualizadoEm']).executeTakeFirst());
  res.setHeader('Cache-Control', 'private, no-cache');
  res.json(m?.imagem ? { imagem: `data:${m.tipo};base64,${m.imagem.toString('base64')}`, atualizadoEm: m.atualizadoEm } : { imagem: null, atualizadoEm: null });
});

// PUT /api/empresa/marca { imagem: 'data:image/png;base64,…' } → só o administrador
empresaRotas.put('/marca', exigirAdministrador, async (req, res) => {
  const { imagem } = validar(z.object({ imagem: z.string({ error: 'Envie a imagem' }).max(600_000, 'Imagem grande demais') }), req.body);
  // PNG recortado no navegador: quadrado, até 512 px e 300 KB
  const bytes = pngQuadrado(imagem, { ladoMin: 32, ladoMax: 512, bytesMax: 300 * 1024 });
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw naoAutenticado();
  await noTenant(req, async (trx) => {
    await trx
      .insertInto('empresasMarca')
      .values({ empresaId: u.tenantId, imagem: bytes, atualizadoPor: u.id })
      .onConflict((oc) => oc.column('empresaId').doUpdateSet({ imagem: bytes, atualizadoEm: new Date(), atualizadoPor: u.id }))
      .execute();
    await logMarca(trx, u.id, u.tenantId, 'alteracao');
  });
  res.sendStatus(204);
});

/** Tira uma das imagens; a linha sai quando as duas ficam vazias */
async function tirarImagem(trx: Trx, tenantId: string, coluna: 'imagem' | 'imagemEtiqueta') {
  const r = await trx.updateTable('empresasMarca').set({ [coluna]: null }).where('empresaId', '=', tenantId).where(coluna, 'is not', null).executeTakeFirst();
  await trx.deleteFrom('empresasMarca').where('empresaId', '=', tenantId).where('imagem', 'is', null).where('imagemEtiqueta', 'is', null).execute();
  return Number(r.numUpdatedRows) > 0;
}

// DELETE /api/empresa/marca → só o administrador (a logo da etiqueta continua)
empresaRotas.delete('/marca', exigirAdministrador, async (req, res) => {
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw naoAutenticado();
  await noTenant(req, async (trx) => {
    if (await tirarImagem(trx, u.tenantId, 'imagem')) await logMarca(trx, u.id, u.tenantId, 'exclusao');
  });
  res.sendStatus(204);
});

/* ---------- Logo da etiqueta (imagem das etiquetas de produto; em geral preto e branco) ---------- */

// GET /api/empresa/marca-etiqueta → { imagem: data URL | null }
empresaRotas.get('/marca-etiqueta', async (req, res) => {
  const m = await noTenant(req, (trx) => trx.selectFrom('empresasMarca').select(['imagemEtiqueta', 'atualizadoEm']).executeTakeFirst());
  res.setHeader('Cache-Control', 'private, no-cache');
  res.json(m?.imagemEtiqueta ? { imagem: `data:image/png;base64,${m.imagemEtiqueta.toString('base64')}`, atualizadoEm: m.atualizadoEm } : { imagem: null, atualizadoEm: null });
});

// PUT /api/empresa/marca-etiqueta { imagem: 'data:image/png;base64,…' } → só o administrador
empresaRotas.put('/marca-etiqueta', exigirAdministrador, async (req, res) => {
  const { imagem } = validar(z.object({ imagem: z.string({ error: 'Envie a imagem' }).max(800_000, 'Imagem grande demais') }), req.body);
  // PNG no formato da imagem (sem recorte quadrado), reduzido no navegador: até 1000 px e 500 KB
  const bytes = pngLivre(imagem, { ladoMin: 8, ladoMax: 1000, bytesMax: 500 * 1024 });
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw naoAutenticado();
  await noTenant(req, async (trx) => {
    await trx
      .insertInto('empresasMarca')
      .values({ empresaId: u.tenantId, imagem: null, imagemEtiqueta: bytes, atualizadoPor: u.id })
      .onConflict((oc) => oc.column('empresaId').doUpdateSet({ imagemEtiqueta: bytes, atualizadoEm: new Date(), atualizadoPor: u.id }))
      .execute();
    await logMarca(trx, u.id, u.tenantId, 'alteracao', 'Logo da etiqueta');
  });
  res.sendStatus(204);
});

// DELETE /api/empresa/marca-etiqueta → só o administrador (a logo do sistema continua)
empresaRotas.delete('/marca-etiqueta', exigirAdministrador, async (req, res) => {
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw naoAutenticado();
  await noTenant(req, async (trx) => {
    if (await tirarImagem(trx, u.tenantId, 'imagemEtiqueta')) await logMarca(trx, u.id, u.tenantId, 'exclusao', 'Logo da etiqueta');
  });
  res.sendStatus(204);
});
