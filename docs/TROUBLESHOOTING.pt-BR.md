# Resolver problemas

[Visão geral](README.pt-BR.md) | [English](TROUBLESHOOTING.md)

## Não consigo instalar

1. Confira o container com `docker compose ps`.
2. Abra `https://SEU_DOMINIO/health.json` e confira se o certificado é confiável.
3. Abra a página privada `https://SEU_DOMINIO/SUA_CHAVE/configure`. Apenas o domínio ou a porta não são um manifesto.
4. Confirme que `publicBaseUrl` usa esse domínio HTTPS e que `token` tem exatamente 64 caracteres hexadecimais.

Erro HTTP 404 pode indicar chave ou caminho incorreto. HTTP 403 com `client_not_allowed` indica que o endereço do proxy não está em `allowedClients`: autorize somente o conector correto, não qualquer endereço. Após mudar a configuração, recrie só o addon com `docker compose up -d --no-deps --no-build --force-recreate addon`.

## Instalei no computador, mas não aparece na TV

- Confirme que os dois usam a mesma conta Stremio.
- Sincronize os addons na TV e reabra o vídeo.
- Confira se a TV alcança o mesmo endereço HTTPS sem erro de certificado ou DNS.

## Não aparecem opções de legenda embarcada

- O serviço de streaming configurado precisa conter o arquivo exato em reprodução, não outro episódio ou outra edição.
- O container precisa conseguir alcançar esse serviço. Não abra a porta de streaming à internet para contornar o problema.
- O arquivo precisa ter legenda de texto compatível e índice direto. Alguns MKVs têm faixas embarcadas, mas não possuem um índice utilizável.
- O arquivo precisa ser identificado sem ambiguidade. O Stremio pode não informar nome/hash/tamanho; apenas o título não basta.

O protocolo entrega identificadores e informações opcionais do arquivo, não acesso automático ao vídeo de cada pessoa. Consulte a [documentação do Stremio](https://stremio.github.io/stremio-addon-sdk/api/requests/defineSubtitlesHandler.html).

## A opção aparece, mas não tem texto

- Uma faixa nova pode estar em extração. A primeira consulta pode levar minutos; tente a opção **Completa** depois do preparo.
- Apenas a faixa completa é entregue; não há prévia que cresça durante a reprodução. Se o player manteve uma falha anterior, selecione **Nenhuma** e depois a completa já pronta.
- Teste durante uma fala. Pode haver intervalos sem legenda; o addon não ajusta o tempo do player automaticamente.
- Confirme que o idioma existe nesse arquivo. Legendas em imagem e MKVs sem índice direto não são suportados.

Repetir a seleção não resolve toda falha. Se persistir, relate os detalhes seguros abaixo, sem reinstalar nem apagar os dados da TV.

## A primeira legenda demora

A extração busca pequenos trechos na origem do vídeo. Disponibilidade e latência da origem influenciam o tempo; aumentar apenas a CPU pode não ajudar. As legendas prontas usam o cache. Mantenha a pasta `state` persistente e não a apague como manutenção de rotina.

Blocos próximos de legenda são agrupados em leituras limitadas. Cabeçalhos verificados podem ser reutilizados por alguns minutos para o mesmo arquivo e índice quando outro idioma for selecionado. Isso reaproveita metadados, sem extrair outros idiomas antecipadamente, e não garante uma primeira carga instantânea.

No modo independente, o contexto validado do pedido é preservado com o catálogo para retomar uma seleção ainda não extraída após reiniciar o serviço. Catálogos antigos recebem esse contexto ao consultar novamente a lista; reabra o vídeo uma vez se uma seleção antiga retornar `reopen_episode_required`. Faixas completas em cache continuam utilizáveis.

## O Hospedado não oferece a faixa

O erro `ambiguous_source` indica que mais de um torrent corresponde ao nome do arquivo e o aplicativo não enviou tamanho/identificação suficientes para distingui-los. O serviço não escolhe por tentativa. Outra fonte sem ambiguidade ou o modo conectado ao serviço de vídeo podem funcionar; reinstalar o addon não fornece a identificação que falta.

O modo com serviço de vídeo permite uma extração e duas na fila. O independente usa um único trabalhador, no máximo oito trabalhos no total contando o ativo e dois por instalação. Quando ocupado, o serviço pode retornar HTTP 503 com `Retry-After`, evitando esgotar o servidor. A versão atual não foi dimensionada como serviço público compartilhado.

## Como relatar com segurança

Informe a versão do addon, modelo da TV/versão do aplicativo, formato da legenda se souber, ação realizada, tempo aproximado e mensagem de erro. Diga se a falha está na instalação, nas opções ausentes ou na exibição do texto.

Não envie configuração, URL completa de manifesto/legenda, chave, credenciais, vídeo nem transcrição da legenda. Confira fotos e logs do proxy para não expor caminhos privados. Não publique a página autenticada `status.json`.
