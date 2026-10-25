import express, { Router } from 'express';
import type { Request } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Trx } from '../../db/contexto.js';
import { apagarAnexo, enviarAnexo, linkAnexo } from '../../core/r2.js';
import { naoAutenticado, naoEncontrado, requisicaoInvalida } from '../../core/erros.js';
import { noTenant, validar, zUuid } from '../../core/http.js';

/**
 * /api/arquivos — anexos dos lançamentos. O arquivo vai para o bucket privado do R2; aqui ficam só os dados.
 * Enviar: POST com o conteúdo bruto (application/octet-stream) e ?nome=. Abrir: GET /:id/link (5 minutos).
 */
export const arquivosRotas = Router();

/** 10 MB, como avisa a tela */
const TAMANHO_MAXIMO = 10 * 1024 * 1024;

/** Imagens, PDF e XML (notas fiscais) */
const TIPOS: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  heic: 'image/heic',
  xml: 'application/xml',
};

const zNome = z
  .string()
  .trim()
  .min(1, 'Informe o nome do arquivo')
  .max(200)
  // Só o nome (sem pastas), sem caracteres de controle
  .transform((v) => v.replace(/^.*[\\/]/, '').replace(/[\x00-\x1f]/g, ''));

const publico = (a: { id: string; nome: string; tipoMime: string; tamanho: number }) => ({ id: a.id, nome: a.nome, tipo: a.tipoMime, tamanho: a.tamanho });

/**
 * Confere e guarda um arquivo enviado (corpo bruto + nome): vai para o R2 e depois para o banco.
 * tipos = extensões aceitas (padrão: as da tela de anexos); maximo = tamanho máximo em bytes (padrão 10 MB).
 * Usada pelo envio de anexos, das fotos de produto e pela leitura com IA.
 */
export async function receberArquivo(req: Request, nomeBruto: unknown, corpo: unknown, tipos: Record<string, string> = TIPOS, maximo = TAMANHO_MAXIMO) {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  const nome = validar(zNome, nomeBruto);
  if (!Buffer.isBuffer(corpo) || !corpo.length) throw requisicaoInvalida('O arquivo está vazio');
  if (corpo.length > maximo) throw requisicaoInvalida(`O arquivo passa de ${maximo / 1024 / 1024} MB`);
  const extensao = /\.([a-z0-9]+)$/i.exec(nome)?.[1]?.toLowerCase() ?? '';
  const tipo = tipos[extensao];
  if (!tipo) throw requisicaoInvalida(`Tipo de arquivo não permitido: envie ${Object.keys(tipos).join(', ').toUpperCase()}`);
  return { nome, tipo, corpo };
}

/** Grava no R2 e no banco; se o banco falhar, o arquivo sai do R2. pasta = subpasta da empresa (ex.: "produtos") */
export async function guardarArquivo(req: Request, a: { nome: string; tipo: string; corpo: Buffer }, pasta = '') {
  const u = req.usuario!;
  const id = crypto.randomUUID();
  const chave = `${u.escopo === 'tenant' ? u.tenantId : ''}/${pasta ? `${pasta}/` : ''}${id}`;
  await enviarAnexo(chave, a.corpo, a.tipo);
  try {
    const r = await noTenant(req, (trx) =>
      trx.insertInto('arquivos').values({ id, nome: a.nome, tipoMime: a.tipo, tamanho: a.corpo.length, chave }).returning(['id', 'nome', 'tipoMime', 'tamanho']).executeTakeFirstOrThrow(),
    );
    return publico(r);
  } catch (e) {
    await apagarAnexo(chave).catch(() => undefined);
    throw e;
  }
}

export const TAMANHO_MAXIMO_ARQUIVO = TAMANHO_MAXIMO;

// POST /api/arquivos?nome=comprovante.pdf (corpo = o arquivo) → { id, nome, tipo, tamanho }
arquivosRotas.post('/', express.raw({ type: () => true, limit: TAMANHO_MAXIMO + 1024 }), async (req, res) => {
  const a = await receberArquivo(req, req.query.nome, req.body);
  res.status(201).json(await guardarArquivo(req, a));
});

/** Fotos de produto: só imagem (JPG, PNG, WEBP) e até 2 MB; ficam na subpasta "produtos" da empresa */
const TIPOS_FOTO: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const TAMANHO_MAXIMO_FOTO = 2 * 1024 * 1024;

// POST /api/arquivos/foto?nome=frente.jpg (corpo = a imagem) → { id, nome, tipo, tamanho }
// O corpo aceita até 10 MB para a recusa sair com a mensagem certa ("passa de 2 MB") em vez de um 413 genérico
arquivosRotas.post('/foto', express.raw({ type: () => true, limit: TAMANHO_MAXIMO + 1024 }), async (req, res) => {
  const a = await receberArquivo(req, req.query.nome, req.body, TIPOS_FOTO, TAMANHO_MAXIMO_FOTO);
  res.status(201).json(await guardarArquivo(req, a, 'produtos'));
});

async function obter(trx: Trx, id: string) {
  const a = await trx.selectFrom('arquivos').select(['id', 'nome', 'tipoMime', 'tamanho', 'chave']).where('id', '=', id).executeTakeFirst();
  if (!a) throw naoEncontrado('Arquivo não encontrado');
  return a;
}

// GET /api/arquivos/:id/link → { url } temporária (5 min) para abrir/baixar
arquivosRotas.get('/:id/link', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const a = await noTenant(req, (trx) => obter(trx, id));
  res.json({ url: await linkAnexo(a.chave, a.nome), nome: a.nome, tipo: a.tipoMime });
});

arquivosRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const a = await noTenant(req, async (trx) => {
    const x = await obter(trx, id);
    await trx.deleteFrom('arquivos').where('id', '=', id).execute();
    return x;
  });
  await apagarAnexo(a.chave).catch((e) => console.error('Falha ao apagar o anexo no R2:', e));
  res.sendStatus(204);
});

/**
 * Remove os arquivos (registro + R2) — usada ao excluir lançamentos ou tirar anexos.
 * Arquivo ainda anexado em outro lançamento/parcela (ex.: edição em lote) fica.
 */
export async function apagarArquivos(trx: Trx, todos: string[]) {
  if (!todos.length) return [];
  const usados = new Set(
    (
      await sql<{ id: string }>`
        select a.value ->> 'arquivoId' as id from lancamentos l, jsonb_array_elements(l.anexos) a where a.value ->> 'arquivoId' = any(${todos})
        union
        select a.value ->> 'arquivoId' from lancamento_parcelas p, jsonb_array_elements(p.anexos) a where a.value ->> 'arquivoId' = any(${todos})
        union
        select arquivo_id::text from documentos_importados where situacao <> 'resolvido' and arquivo_id::text = any(${todos})
      `.execute(trx)
    ).rows.map((r) => r.id),
  );
  const ids = todos.filter((id) => !usados.has(id));
  if (!ids.length) return [];
  const lista = await trx.selectFrom('arquivos').select(['id', 'chave']).where('id', 'in', ids).execute();
  if (lista.length) await trx.deleteFrom('arquivos').where('id', 'in', lista.map((a) => a.id)).execute();
  return lista.map((a) => a.chave);
}
