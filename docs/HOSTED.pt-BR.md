# Servidor Independente

[Início](README.pt-BR.md) | [English](HOSTED.md) | [Segurança](../SECURITY.md)

Modo experimental para quem administra o próprio servidor. Não precisa do IP da TV nem de debrid pago. O Stremio original continua igual. A publicação aberta ao catálogo da comunidade ainda não está liberada: há uma [pendência de segurança no motor](../SECURITY.md#known-independent-engine-advisory).

## 1. Preparar

Use Linux ARM64 com Docker Compose, armazenamento que respeite permissões Linux e um domínio HTTPS confiável para a TV. ARM64 é a arquitetura do backend já qualificado; outras arquiteturas ainda precisam de validação. A compilação Rust pode precisar de mais recursos do que o container em execução.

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

## 4. Medir e Atualizar

O `/health.json` privado mostra fila, cache e agregados diários de até 14 dias. Entregas HTTP concluídas contam como instalações ativas, não como pessoas únicas ou reprodução confirmada. Testes internos e instalações externas ficam separados; instalações antigas não classificadas não são presumidas externas. Não há envio de métricas ao mantenedor.

Compare separadamente cache, fila, resolução da fonte, descoberta, extração e entrega. Os intervalos de latência permitem estimar percentis, não medir percentis exatos. Não use o primeiro byte de uma resposta pendente como tempo de legenda pronta.

Antes de atualizar, preserve a imagem atual e faça um backup consistente:

```sh
backup="../ssb-hosted-backups/$(date +%Y%m%d-%H%M%S)"
sudo install -d -m 700 "$backup"
docker image tag "$(docker inspect --format '{{.Image}}' samsung-subtitle-bridge-hosted)" samsung-subtitle-bridge:hosted-rollback
docker compose -f compose.hosted.yaml stop hosted
sudo tar -czf "$backup/state.tar.gz" private hosted-state compose.hosted.yaml
sudo gzip -t "$backup/state.tar.gz"
docker compose -f compose.hosted.yaml start hosted
```

Valide também a restauração em uma pasta isolada, nunca por cima dos dados em uso. O backup contém chaves: use armazenamento privado ou criptografado. `hosted-pieces` é temporário e não precisa ser copiado; não o reutilize como diretório de biblioteca ou backup.

Depois de revisar a versão, execute `git pull --ff-only`, compile novamente e aplique com `docker compose -f compose.hosted.yaml up -d --no-deps --no-build hosted`. Confira saúde, HTTPS e texto na TV. Clientes recebem melhorias no servidor nas próximas consultas; mudanças de manifesto podem exigir sincronizar e reabrir o vídeo. Não precisam reinstalar a cada correção.

Para voltar à imagem compatível anterior, mantendo o estado atual:

```sh
SSB_HOSTED_IMAGE=samsung-subtitle-bridge:hosted-rollback docker compose -f compose.hosted.yaml up -d --no-deps --no-build hosted
```

Não restaure chaves revogadas nem dados antigos sobre dados recentes. Migrações incompatíveis exigem um plano específico. Não reinicie o Docker inteiro nem remova volumes, imagens de recuperação ou backups.

[Apoiar no Buy Me a Coffee](https://buymeacoffee.com/hey_leao). Doações são opcionais e não liberam recursos exclusivos.
