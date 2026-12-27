# Instalação Community com Docker

[Início](README.pt-BR.md) | [English](HOSTED.md) | [Segurança](../SECURITY.md)

Instale o Samsung Subtitle Bridge Community no seu próprio servidor. O motor torrent incluído não depende do IP da TV nem de debrid pago; o Stremio original continua igual. Consulte a [correção nativa e os avisos restantes](../SECURITY.md#native-dependency-status) antes de instalar. Este guia não abre um serviço público compartilhado nem envia o addon ao catálogo da comunidade.

## 1. Preparar

Os passos de criação são para uma instalação manual nova. Se já usou `setup.py`, não gere configuração nem chaves novamente; siga o [guia do script](SETUP.pt-BR.md).

Use Linux ARM64 ou x86-64 (AMD64) com Docker Compose, armazenamento que respeite permissões Linux e um domínio HTTPS confiável para a TV. A compilação pública nativa e a conversão torrent → SRT em teste isolado cobrem as duas arquiteturas de 64 bits; isso não garante todas as combinações de TV/arquivo. ARM/x86 de 32 bits não são suportados. A compilação Rust pode precisar de mais recursos do que o container em execução. Para preparo automático, use o [guia do instalador](SETUP.pt-BR.md).

O serviço fica limitado a 1 CPU e 1 GiB de RAM. Reserve pelo menos 3 GiB para dados temporários, além de espaço para compilação, imagens e backups. Isso não garante uma quantidade de usuários. Uma única extração fica ativa por vez.

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git
cd samsung-subtitle-bridge-community
install -d -m 700 private hosted-state hosted-pieces
cp config.hosted.example.json private/hosted.json
openssl rand -hex 32 > private/hosted-invite
openssl rand -hex 32
```

Edite `private/hosted.json`: coloque a última chave gerada em `token` e seu domínio em `publicBaseUrl`. **Não troque `engineUrl` pelo IP da TV**: neste modo ele aponta para o motor interno. O código em `hosted-invite` serve para criar instalações; não o publique.

Confira se `172.30.43.0/28` está livre. Se não estiver, ajuste a rede no Compose e o gateway correspondente em `allowedClients`. Esses endereços identificam o proxy, não os espectadores.

```sh
sudo chown -R 1000:1000 private hosted-state hosted-pieces
sudo chmod 700 private hosted-state hosted-pieces
sudo chmod 600 private/hosted.json private/hosted-invite
docker compose -f compose.hosted.yaml build hosted
docker compose -f compose.hosted.yaml up -d --no-build hosted
docker compose -f compose.hosted.yaml ps
curl --fail http://127.0.0.1:17020/health.json
```

A compilação usa uma revisão fixa do rqbit, patch e lockfile incluídos, sem binário do mantenedor nem imagem privada. A receita pública deve ser qualificada no seu ambiente; não é uma imagem pré-compilada certificada. Não desative verificações para contornar uma falha.

## 2. Conectar o HTTPS

No proxy do próprio servidor, aponte o domínio para `http://127.0.0.1:17020`. Mantenha essa porta local. Não exponha `11470` nem `3030`.

Publique somente requisições de leitura dos caminhos privados do protocolo:

```text
^/[a-f0-9]{64}/(manifest[.]json|subtitles/(movie|series)/.*[.]json|subtitle/[a-f0-9]{64}/[a-f0-9]{64}([.]preview)?[.]srt)$
```

Mantenha `/health.json`, `/configure`, `/configure.js` e `/installations` fora da rota pública. Use uma rota administrativa privada para o cadastro. Não registre caminhos com chaves nos logs. Desative buffer/cache das respostas de legenda e permita respostas longas, de pelo menos 400 segundos no proxy de origem. Intermediários podem impor outros limites; não ignore erros TLS.

## 3. Instalar na Conta

1. Pela rota administrativa privada, abra `/configure`, escolha o idioma e informe o código de `private/hosted-invite`.
2. Clique para abrir o Stremio e confirme a instalação no aplicativo oficial do computador.
3. Na TV, use a mesma conta e escolha **Sincronizar addons**.
4. Reabra o vídeo e selecione **Hospedado: … - Completa**.

Cada cadastro recebe uma chave própria. Não use um único link pessoal para todos e **não envie esse link ao catálogo público**. O código de convite não deve acompanhar o manifesto.

A fonte precisa informar um nome MKV exato e não ambíguo. Legendas ASS/SSA/SRT/WebVTT são convertidas para SRT; não há tradução, OCR, PGS nem transcodificação de vídeo. Peers lentos podem fazer uma extração nova ultrapassar dois minutos. Somente faixas completas são oferecidas; uma prévia antiga já carregada no player não cresce automaticamente.

## Rota rápida

A seleção de uma faixa indexada de idioma único pode usar primeiro um SRT/ASS do mesmo torrent, com nome-base, pasta e idioma compatíveis. Sem arquivo seguro e válido, o MKV continua sendo usado. A verificação normal da origem permanece obrigatória; o motor não troca de episódio ou edição para buscar uma legenda. Não é preciso alterar o `engineUrl`, o convite ou a chave. Veja [regras e limitações](FAST-PATH.pt-BR.md).

## Addons de Streams

O `/configure` aceita até cinco addons de streams, um endereço HTTPS de manifesto por linha. Só eles são consultados para achar o arquivo em reprodução; sem lista, vale o Torrentio padrão. Para trocar a lista é preciso instalar de novo.

- Só servem streams que informam torrent, posição e nome do arquivo. Links prontos (debrid) são contados como `url_only` no registro e nunca abertos.
- Chaves de debrid reconhecidas são retiradas do endereço antes de guardar.
- Endereço com configuração privada codificada é recusado, porque pode conter uma credencial. Use `HOSTED_ADDON_PRIVATE_CONFIG=1` para aceitar e guardar esses endereços cifrados.
- Os endereços são cifrados com uma chave derivada do código de convite. Mantenha esse código no backup: trocá-lo torna as listas guardadas ilegíveis.

## 4. Medir e Atualizar

### Armazenamento e Limpeza

| Pasta | Conteúdo | Cuidados |
| --- | --- | --- |
| `private` | Configuração e código de convite | Backup privado; nunca publique. |
| `hosted-state` | Chaves/permissões, SQLite e legendas convertidas | Persistir e copiar no backup; não compartilhar entre serviços independentes. |
| `hosted-pieces` | Pedaços temporários do torrent | Pasta exclusiva e descartável, limitada a 2 GiB; não é uma biblioteca de vídeos. |

O cache de legendas completas tem limite de 256 MiB e expira após 48 horas sem acesso. A limpeza roda a cada minuto e após os trabalhos, preservando entradas em uso. As legendas podem ficar comprimidas em gzip no disco; o servidor as descomprime para entregar SRT normal ao Stremio. O addon não mantém outra cópia do arquivo de texto original. Não apague o SQLite nem os cadastros para liberar espaço de cache.

### Medição e Atualização

O `/health.json` privado mostra fila, cache e agregados diários de até 14 dias. Entregas HTTP concluídas contam como instalações ativas, não como pessoas únicas ou reprodução confirmada. Testes internos e instalações externas ficam separados; instalações antigas não classificadas não são presumidas externas. Falhas são contadas por fase (`request`, `limit`, `queue`, `resolve`, `discover`, `extract`, `deliver`) e por um código fixo, como `rate_limited` ou `closed`; mensagens, caminhos e nomes de mídia nunca são gravados. As últimas 50 extrações concluídas guardam faixa de tamanho de 256 MiB, MiB baixados, leituras, número de falas, duração e número de segmentos, sem instalação, nome de arquivo ou tamanho exato. Arquivos de até 8 GiB são aceitos por padrão (`SSB_MAX_MEDIA_GIB`, 1-32; a extração comporta até 12 GiB); maiores são recusados com a faixa de tamanho (`media_too_large_le3g`, `_le6g`, `_le12g`, `_gt12g`). Um torrent cujo enxame não manda a lista de arquivos em 60 s (`SSB_METADATA_TIMEOUT_S`, 5-60), ou o cabeçalho do MKV em três leituras de 20 s (`SSB_DISCOVERY_READ_ATTEMPTS`, 1-3; `SSB_DISCOVERY_READ_TIMEOUT_S`, 1-20), recebe `source_swarm_unavailable`. Com o motor ocioso, um enxame que perdeu o prazo da lista de arquivos é consultado de novo por até mais 2 minutos (`SSB_LATE_METADATA_S`, 0-300, 0 desliga), de novo após uma pausa curta se o rqbit desistir antes; qualquer pedido novo cancela isso na hora. Só o arquivo .torrent é guardado (32 arquivos, 8 MiB, 6 h), e o próximo pedido dessa fonte abre sem esperar. O log do container conta cada consulta como `late_metadata` com `cached`, `cancelled` ou `timed_out`, os segundos gastos, o número de tentativas e o último status de recusa do rqbit. Quando o cache de pedaços de 2 GiB chega a 1,5 GiB durante uma extração, as falas já validadas ficam no checkpoint, o torrent e seus pedaços são descartados e a extração continua num novo segmento (no máximo 8). Uma faixa pode ter até 6.000 falas indexadas; 12 leituras rodam em paralelo; com swarm lento, o grupo de falas que estoura o tempo volta para a fila (até 4 vezes) e as leituras paralelas caem pela metade, até 2. Catálogos na fila passam à frente de extrações na fila; o trabalho ativo nunca é interrompido. Logo depois do catálogo, se não houver mais nada na fila, a faixa no idioma da instalação (Brasil primeiro para português, nunca faixas forçadas/de placas) é preparada em segundo plano; isso usa uma cota do serviço de 4 por hora, não a da instalação, e para assim que alguém pede outro trabalho (o checkpoint é mantido). Instalações com todos os idiomas nunca são preparadas. Se o swarm de uma fonte não entrega nada ao ler o índice, até duas outras fontes com o mesmo nome e tamanho são tentadas. Faixas sem idioma (`und`) recebem rótulo pelo nome da faixa ou, depois da primeira extração, pelo texto ("detectado"); isso muda só o rótulo, nunca a legenda em cache. Falhas (fonte ambígua ou não MKV, arquivo grande demais, swarm sem dados, limite por hora, nenhuma faixa no idioma da instalação) devolvem a lista vazia; o motivo fica no log de pedidos. Uma entrada de aviso aparecia na TV como legenda que falha ao carregar. Um pedido só com o nome do arquivo, que vários torrents podem ter, lista as legendas do único arquivo desse episódio e nome que já as tem (registrado como `hit: name_only_cache_hit`); nada é buscado ou extraído só pelo nome. O motor baixa a até 24 MiB/s com 48 peers por padrão; o operador pode ajustar com `SSB_DOWNLOAD_MIBPS` (1-64) e `SSB_PEER_LIMIT` (8-96). Não há envio de métricas ao mantenedor. Cada instalação tem 30 buscas novas por hora (`SSB_SEARCHES_PER_HOUR`, 1-120); o segundo pedido da TV para o mesmo episódio em até 10 min não é cobrado de novo, e um limite esgotado devolve a lista vazia.

Compare separadamente cache, fila, resolução da fonte, descoberta, extração e entrega. Os intervalos de latência permitem estimar percentis, não medir percentis exatos. Não use o primeiro byte de uma resposta pendente como tempo de legenda pronta.

Antes de atualizar, preserve a imagem atual e faça um backup consistente:

Se a instalação foi criada pelo script, defina primeiro `export COMPOSE_PROJECT_NAME=samsung-subtitles-community` neste terminal. Mantenha esse valor em todos os comandos Compose abaixo. Depois de revisar uma atualização/reversão compatível, use `setup.py adopt-image --accept-reviewed-image` para registrar a imagem em uso, sem trocar chaves ou dados.

```sh
stamp="$(date +%Y%m%d-%H%M%S)"
backup="../ssb-hosted-backups/$stamp"
rollback_image="samsung-subtitle-bridge:hosted-rollback-$stamp"
sudo install -d -m 700 "$backup"
docker image tag "$(docker inspect --format '{{.Image}}' samsung-subtitle-bridge-hosted)" "$rollback_image"
printf '%s\n' "$rollback_image" | sudo tee "$backup/image.txt" >/dev/null
git rev-parse HEAD | sudo tee "$backup/source-commit.txt" >/dev/null
docker compose -f compose.hosted.yaml stop hosted
sudo tar -czf "$backup/state.tar.gz" private hosted-state compose.hosted.yaml
sudo gzip -t "$backup/state.tar.gz"
docker compose -f compose.hosted.yaml start hosted
```

Teste a restauração em pasta isolada antes de trocar a imagem:

```sh
restore="$backup/restore-check"
sudo install -d -m 700 "$restore"
sudo tar -xzf "$backup/state.tar.gz" -C "$restore"
sudo test -s "$restore/private/hosted.json"
sudo test -s "$restore/hosted-state/hosted.sqlite"
docker run --rm --network none --read-only --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,src=$(sudo realpath "$restore/hosted-state"),dst=/restore" \
  --entrypoint node "$rollback_image" -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/restore/hosted.sqlite");
const rows = db.prepare("PRAGMA integrity_check").all();
db.prepare("SELECT count(*) FROM installations").get();
db.prepare("SELECT count(*) FROM grants").get();
db.close();
if (rows.length !== 1 || rows[0].integrity_check !== "ok") throw Error("Backup inválido");
console.log("SQLite OK");'
```

Isso verifica o banco SQLite restaurado, nunca os dados em uso. O backup contém chaves: use armazenamento privado ou criptografado. `hosted-pieces` é temporário e não precisa ser copiado; não o reutilize como diretório de biblioteca ou backup. Se algum comando de backup ou validação falhar, reinicie o serviço existente e interrompa a atualização.

Depois de revisar a versão e preservar alterações locais, execute em ordem e pare se qualquer comando falhar:

```sh
git pull --ff-only
docker compose -f compose.hosted.yaml build hosted
docker compose -f compose.hosted.yaml up -d --no-deps --no-build hosted
docker compose -f compose.hosted.yaml ps
curl --fail http://127.0.0.1:17020/health.json
```

Confira saúde, HTTPS e texto na TV. Clientes recebem melhorias no servidor nas próximas consultas; mudanças de manifesto podem exigir sincronizar e reabrir o vídeo. Não precisam reinstalar a cada correção.

Para voltar à imagem compatível anterior, mantendo o estado atual:

```sh
rollback_image="$(sudo cat "$backup/image.txt")"
SSB_HOSTED_IMAGE="$rollback_image" docker compose -f compose.hosted.yaml up -d --no-deps --no-build hosted
```

Em outro terminal, defina `backup` com a pasta da cópia escolhida antes de ler `image.txt`. Cada atualização tem uma tag própria; não a sobrescreva.

Não restaure chaves revogadas nem dados antigos sobre dados recentes. Migrações incompatíveis exigem um plano específico. Não reinicie o Docker inteiro nem remova volumes, imagens de recuperação ou backups.

[Apoiar no Buy Me a Coffee](https://buymeacoffee.com/hey_leao). Doações são opcionais e não liberam recursos exclusivos.
