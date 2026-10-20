// Teste ponta a ponta em HOMOLOGAÇÃO: emite, gera DANFE e (opcional) cancela.
// Uso: npm run teste -- <nfce|nfe> [--cancelar]
import { Emissor } from './fiscal/emissor.js';

const tipo = process.argv[2];
if (tipo !== 'nfce' && tipo !== 'nfe') throw new Error('Uso: npm run teste -- <nfce|nfe> [--cancelar]');
const cancelar = process.argv.includes('--cancelar');

const emissor = await Emissor.criar();
const env = emissor.env;

const resultado = await emissor.emitir({
  modelo: tipo === 'nfce' ? 65 : 55,
  serie: Number(env.nfceSerie),
  itens: [
    { codigo: '1', descricao: 'PRODUTO TESTE', ncm: '21069090', cfop: 5102, unidade: 'UN', quantidade: 2, valorUnitario: 1.5 },
  ],
  pagamentos: [{ tPag: '01', valor: 5 }],
  // NF-e exige destinatário; aqui um consumidor (CPF válido de teste) na mesma cidade do emitente
  ...(tipo === 'nfe' && {
    destinatario: {
      cpfCnpj: '11144477735',
      nome: 'CONSUMIDOR TESTE',
      endereco: {
        logradouro: env.logradouro,
        numero: '1',
        bairro: env.bairro,
        codMunicipio: env.codMunicipio,
        municipio: env.municipio,
        uf: env.uf,
        cep: env.cep,
      },
    },
  }),
});
console.log('\n✅ Autorizada:', resultado);
console.log('DANFE:', await emissor.danfe(resultado.chave));

if (cancelar) {
  console.log('Cancelamento:', await emissor.cancelar(resultado.chave, 'Cancelamento de nota emitida em teste de homologacao'));
}
