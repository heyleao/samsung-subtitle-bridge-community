# Como Usar

[Início](README.pt-BR.md) | [Instalar com o script](SETUP.pt-BR.md) | [Instalação manual](HOSTED.pt-BR.md) | [Problemas comuns](TROUBLESHOOTING.pt-BR.md)

Guia curto, do começo ao fim: o que o projeto faz, como subir no seu servidor, como usar na TV e o que esperar.

## O Que Ele Faz

O app oficial do Stremio nas TVs Samsung (Tizen) não mostra as legendas que já vêm dentro do arquivo MKV. Este addon resolve isso pelo lado do servidor:

1. A TV pede legendas ao addon para o episódio ou filme que está tocando.
2. O servidor acha o mesmo torrent pelos seus addons de streams e lê só o cabeçalho do MKV para listar as faixas de legenda de texto.
3. Quando você escolhe uma faixa, o servidor baixa só os pedaços com as falas dessa faixa, monta um SRT completo e entrega à TV como legenda externa.

Nada é instalado na TV, e o firmware e o app continuam como estão.

## Requisitos

- Um servidor Linux ARM64 ou x86-64 com Docker Engine, Docker Compose e Python 3.11+.
- Pelo menos 8 GiB livres para compilar a imagem e guardar dados. O serviço roda com 1 CPU e 1 GiB de memória.
- Um domínio seu com HTTPS válido, atrás de um proxy reverso (Caddy, nginx, Traefik ou outro). A TV não aceita addon sem HTTPS.
- Uma conta do Stremio usada no computador e na TV. Os torrents são procurados nos addons de streams que você indicar; sem lista, vale o Torrentio padrão.

## 1. Subir o Servidor

O jeito recomendado é o script, que gera as chaves, compila a imagem e cria a primeira instalação:

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git
cd samsung-subtitle-bridge-community
sudo python3 setup.py check
sudo python3 setup.py install --domain legendas.seu-dominio.com --accept-experimental
```

O serviço escuta em `127.0.0.1:17020`. Aponte o proxy HTTPS do seu domínio para esse endereço e confira:

```sh
sudo python3 setup.py check-https
sudo python3 setup.py status
```

Detalhes, backup e atualização: [Instalar com o script](SETUP.pt-BR.md). Para montar tudo sem o script, siga a [instalação manual](HOSTED.pt-BR.md).

## 2. Instalar no Stremio

1. O script gera uma página HTML privada em `private/`. Leve-a ao computador por um canal seguro e abra no navegador.
2. Confirme a instalação no Stremio do computador. Na página de configuração, você pode indicar até 5 addons de streams (um endereço HTTPS de manifesto por linha) para o servidor consultar.
3. Na TV, entre com a mesma conta do Stremio e sincronize os addons.

Para outra pessoa, gere uma instalação própria, com chave e cota separadas:

```sh
sudo python3 setup.py create-installation --language por
```

Nunca publique a página, o link do manifesto nem a pasta `private/`: o link contém a chave da instalação.

## 3. Assistir com Legenda na TV

1. Abra o episódio ou filme pelo mesmo torrent que o servidor consegue achar.
2. Abra o menu de legendas. As faixas do addon aparecem com o idioma e a marcação **Completa**.
3. Escolha a faixa. A primeira extração de um arquivo leva de alguns segundos a alguns minutos, conforme o torrent. Depois disso, a mesma legenda vem do cache na hora, também para outras instalações.

Se a lista vier vazia, espere um pouco e abra o menu de legendas de novo. A primeira busca por um torrent pode levar até um minuto.

## Ajustes Opcionais

Os valores padrão servem para a maioria dos casos. Para mudar, acrescente um bloco `environment:` ao serviço `hosted` no `compose.hosted.yaml` e recrie o container:

```yaml
    environment:
      SSB_MAX_MEDIA_GIB: "8"
      SSB_SEARCHES_PER_HOUR: "30"
```

| Variável | Padrão | Faixa | Para que serve |
| --- | --- | --- | --- |
| `SSB_MAX_MEDIA_GIB` | 8 | 1-32 | Tamanho máximo do arquivo de vídeo aceito, em GiB. |
| `SSB_SEARCHES_PER_HOUR` | 30 | 1-120 | Buscas novas por hora em cada instalação. O segundo pedido da TV para o mesmo episódio não conta de novo. |
| `SSB_METADATA_TIMEOUT_S` | 60 | 5-60 | Segundos de espera pela lista de arquivos do torrent. |
| `SSB_LATE_METADATA_S` | 120 | 0-300 | Tempo extra, em segundo plano e só com o motor livre, para um torrent que perdeu a espera. Com 0, fica desligado. |
| `SSB_DISCOVERY_READ_ATTEMPTS` | 3 | 1-3 | Tentativas de ler o cabeçalho do MKV. |
| `SSB_DISCOVERY_READ_TIMEOUT_S` | 20 | 1-20 | Segundos por tentativa de leitura do cabeçalho. |
| `SSB_DOWNLOAD_MIBPS` | 24 | 1-64 | Velocidade máxima de download do motor, em MiB/s. |
| `SSB_PEER_LIMIT` | 48 | 8-96 | Número máximo de peers por torrent. |

## Limites Conhecidos

- **Só legenda de texto dentro de MKV** (SRT, ASS/SSA, WebVTT). Legendas em imagem (PGS, VobSub) não funcionam: não há OCR nem tradução.
- **Arquivos até 8 GiB por padrão.** Arquivos 4K maiores costumam rodar melhor por serviços de debrid, que este projeto não suporta.
- **Torrent sem seeders falha.** Se o enxame não manda a lista de arquivos ou o cabeçalho a tempo, a lista vem vazia. A busca em segundo plano pode guardar o torrent para a próxima tentativa.
- **Um torrent por vez.** O motor abre um torrent de cada vez. Pedidos novos esperam na fila, e o trabalho ativo não é interrompido.
- **A TV às vezes pede só pelo nome do arquivo.** Quando vários torrents têm o mesmo nome, o servidor só lista a legenda se exatamente um deles já tiver legenda pronta. Ele nunca busca nem extrai só pelo nome. Se a lista vier vazia, feche e abra o menu de legendas, ou o vídeo, de novo.
- **Sem debrid.** O servidor não guarda credenciais de terceiros nem usa Real-Debrid, TorBox ou similares.
- **Uma prévia já carregada na TV não é trocada** pela legenda completa: escolha a faixa de novo depois que ela ficar pronta.

## Problemas Comuns

| O que aparece | O que fazer |
| --- | --- |
| O addon não aparece na TV | Confira se a TV usa a mesma conta do computador e sincronize os addons de novo. |
| A lista de legendas vem vazia | Espere até um minuto e abra o menu de novo. Confira se o vídeo é MKV e se o torrent tem seeders. Veja o log do container (`docker logs`): cada pedido registra o motivo, como `source_swarm_unavailable`, `ambiguous_source`, `media_too_large_*` ou `rate_limited`. |
| "Failed to load external subtitles" | A TV pode ter perdido a conexão durante a extração. Escolha a faixa de novo em alguns instantes. Confira também o HTTPS com `setup.py check-https`. |
| A faixa aparece, mas sem texto em alguns trechos | Pode haver intervalos sem fala. Teste durante um diálogo. |
| Extração muito lenta | Depende do torrent. Com poucos peers, tente outra fonte do mesmo episódio. |

Mais casos em [Problemas comuns](TROUBLESHOOTING.pt-BR.md). Ao relatar um problema, nunca cole links de instalação, chaves, IPs nem o log completo: diga o título, o tamanho aproximado do arquivo e o código de erro do log.

## Desenvolvimento

```sh
npm ci --ignore-scripts
npm run check
```

O `check` compila o projeto e confere os tipos do serviço e do motor torrent. A suíte de testes de regressão é privada e não faz parte deste repositório. Veja [Desenvolvimento e segurança](DEVELOPMENT.md).

Projeto independente, sem vínculo com Samsung ou Stremio. Use somente conteúdo que você tem autorização para acessar.
