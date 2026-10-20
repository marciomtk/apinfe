import express, { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { comPlataforma } from '../../db/contexto.js';
import type { Trx } from '../../db/contexto.js';
import { noTenant, validar, zUuid } from '../../core/http.js';
import { ErroApi, naoAutenticado, naoEncontrado } from '../../core/erros.js';
import { cnpjValido, cpfValido } from '../../core/documentos.js';
import { extrairDocumento } from '../../core/ia.js';
import type { ExtracaoDocumento } from '../../core/ia.js';
import { anexosConfigurado, apagarAnexo } from '../../core/r2.js';
import { configIa } from '../plataforma/ia/servico.js';
import { criarPessoa, zPessoa } from './pessoas/servico.js';
import { apagarArquivos, guardarArquivo, receberArquivo, TAMANHO_MAXIMO_ARQUIVO } from './arquivos.js';

/**
 * /api/importacoes — "Importações" (como no original, só os pendentes): o documento enviado (boleto, nota,
 * recibo…) vira um pendente; a IA configurada no /adm lê em segundo plano e devolve o lançamento sugerido.
 * O fornecedor é achado pelo CPF/CNPJ ou cadastrado. Depois o usuário cria o lançamento ou anexa a um existente.
 */
export const importacoesRotas = Router();

/** Documentos que a IA lê (imagem ou PDF) */
const TIPOS_IA: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
};

/** Meio de pagamento (NF-e) de cada forma que a IA reconhece */
const MEIO: Record<string, string[]> = {
  boleto: ['15'],
  pix: ['17', '20'],
  cartao: ['03', '04'],
  transferencia: ['18', '16'],
  dinheiro: ['01'],
};

const colunas = ['d.id', 'd.codigo', 'd.criadoEm', 'd.nomeArquivo', 'd.tipoMime', 'd.situacao', 'd.erro', 'd.extracao', 'd.tipoLancamento', 'd.pessoaId', 'd.formaPagamentoId', 'd.arquivoId', 'd.enviadoPorNome', 'd.lancamentoId'] as const;

async function obter(trx: Trx, id: string) {
  const d = await trx.selectFrom('documentosImportados as d').leftJoin('pessoas as p', 'p.id', 'd.pessoaId').select([...colunas, 'p.nome as pessoaNome']).where('d.id', '=', id).executeTakeFirst();
  if (!d) throw naoEncontrado('Documento não encontrado');
  return { ...d, codigo: Number(d.codigo), criadoEm: d.criadoEm.toISOString(), pessoaNome: d.pessoaNome ?? '' };
}

/** Lê o documento com a IA e grava o resultado (em segundo plano, depois de responder o envio) */
async function processar(req: Request, id: string, doc: { tipo: string; corpo: Buffer }) {
  try {
    const config = await comPlataforma(undefined, configIa);
    if (!config) throw new ErroApi(409, 'A leitura de documentos com IA não está configurada', 'ia_nao_configurada');
    const ex: ExtracaoDocumento = await extrairDocumento(config, { tipoMime: doc.tipo, conteudo: doc.corpo });
    await noTenant(req, async (trx) => {
      // Fornecedor pelo CPF/CNPJ; sem cadastro, cria (só com documento válido), como no original
      let pessoaId: string | null = null;
      const d = ex.fornecedorDocumento;
      const tipoPessoa = d.length === 14 && cnpjValido(d) ? 'juridica' : d.length === 11 && cpfValido(d) ? 'fisica' : null;
      if (tipoPessoa) {
        const achado = await trx.selectFrom('pessoas').select('id').where('documento', '=', d).executeTakeFirst();
        if (achado) pessoaId = achado.id;
        else if (ex.fornecedorNome)
          pessoaId = (
            await criarPessoa(trx, zPessoa.parse({ tipoPessoa, documento: d, nome: ex.fornecedorNome.toUpperCase(), papeis: { cliente: false, fornecedor: true, transportadora: false } }))
          ).id;
      }
      const meios = MEIO[ex.formaPagamento] ?? [];
      const forma = meios.length
        ? await trx.selectFrom('formasPagamento').select('id').where('meioNfe', 'in', meios).where('ativo', '=', true).orderBy('criadoEm').executeTakeFirst()
        : undefined;
      await trx
        .updateTable('documentosImportados')
        .set({ situacao: 'pronto', erro: '', extracao: JSON.stringify(ex), pessoaId, formaPagamentoId: forma?.id ?? null })
        .where('id', '=', id)
        .execute();
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('Importação: falha ao ler o documento com IA:', msg);
    await noTenant(req, (trx) => trx.updateTable('documentosImportados').set({ situacao: 'erro', erro: msg.slice(0, 500) }).where('id', '=', id).execute()).catch(() => undefined);
  }
}

// GET /api/importacoes → pendentes (processando, prontos e com erro), do mais novo para o mais antigo
importacoesRotas.get('/', async (req, res) => {
  const lista = await noTenant(req, (trx) =>
    trx
      .selectFrom('documentosImportados as d')
      .leftJoin('pessoas as p', 'p.id', 'd.pessoaId')
      .select([...colunas, 'p.nome as pessoaNome'])
      .where('d.situacao', '!=', 'resolvido')
      .orderBy('d.criadoEm', 'desc')
      .limit(200)
      .execute(),
  );
  res.json(lista.map((d) => ({ ...d, codigo: Number(d.codigo), criadoEm: d.criadoEm.toISOString(), pessoaNome: d.pessoaNome ?? '' })));
});

// POST /api/importacoes?nome=boleto.pdf (corpo = o arquivo) → o documento (situacao "processando"); a IA lê em seguida
importacoesRotas.post('/', express.raw({ type: () => true, limit: TAMANHO_MAXIMO_ARQUIVO + 1024 }), async (req, res) => {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  const doc = await receberArquivo(req, req.query.nome, req.body, TIPOS_IA);
  if (!(await comPlataforma(undefined, async (trx) => !!(await trx.selectFrom('integracaoIa').select('id').executeTakeFirst()))))
    throw new ErroApi(409, 'A leitura de documentos com IA ainda não foi configurada. Fale com o suporte.', 'ia_nao_configurada');

  // O documento fica guardado (vira anexo do lançamento) quando o bucket de anexos existe
  const arquivo = anexosConfigurado() ? await guardarArquivo(req, doc) : null;
  const criado = await noTenant(req, async (trx) => {
    const quem = await trx.selectFrom('usuarios').select('nome').where('id', '=', u.id).executeTakeFirst();
    const r = await trx
      .insertInto('documentosImportados')
      .values({ arquivoId: arquivo?.id ?? null, nomeArquivo: doc.nome, tipoMime: doc.tipo, enviadoPorNome: quem?.nome ?? '', extracao: null, pessoaId: null, formaPagamentoId: null, lancamentoId: null })
      .returning('id')
      .executeTakeFirstOrThrow();
    return obter(trx, r.id);
  });
  res.status(201).json(criado);
  void processar(req, criado.id, doc);
});

// PATCH /api/importacoes/:id { tipoLancamento } — "Transformar em" receita/despesa
importacoesRotas.patch('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { tipoLancamento } = validar(z.object({ tipoLancamento: z.enum(['despesa', 'receita']) }), req.body);
  res.json(
    await noTenant(req, async (trx) => {
      await obter(trx, id);
      await trx.updateTable('documentosImportados').set({ tipoLancamento }).where('id', '=', id).execute();
      return obter(trx, id);
    }),
  );
});

// POST /api/importacoes/:id/resolver { lancamentoId } — lançamento criado ou documento anexado a um existente
importacoesRotas.post('/:id/resolver', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { lancamentoId } = validar(z.object({ lancamentoId: zUuid }), req.body);
  await noTenant(req, async (trx) => {
    await obter(trx, id);
    if (!(await trx.selectFrom('lancamentos').select('id').where('id', '=', lancamentoId).executeTakeFirst())) throw naoEncontrado('Lançamento não encontrado');
    await trx.updateTable('documentosImportados').set({ situacao: 'resolvido', lancamentoId }).where('id', '=', id).execute();
  });
  res.sendStatus(204);
});

// DELETE /api/importacoes/:id — exclui o documento (o arquivo sai do R2 se nenhum lançamento usar)
importacoesRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const chaves = await noTenant(req, async (trx) => {
    const d = await obter(trx, id);
    await trx.deleteFrom('documentosImportados').where('id', '=', id).execute();
    return d.arquivoId ? apagarArquivos(trx, [d.arquivoId]) : [];
  });
  for (const chave of chaves) await apagarAnexo(chave).catch((e) => console.error('Falha ao apagar o anexo no R2:', e));
  res.sendStatus(204);
});
