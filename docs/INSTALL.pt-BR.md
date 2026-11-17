# Instalar com Docker

[Voltar ao início](README.pt-BR.md) | [English](INSTALL.md)

Passo a passo para um servidor Linux com Docker Engine e o [plugin Docker Compose](https://docs.docker.com/compose/install/). Execute os comandos no mesmo terminal.

**Este é o modo com serviço de vídeo configurado.** Para usar um motor torrent sem IP da TV, siga o [guia independente](HOSTED.pt-BR.md), observando a pendência de segurança. Não combine os dois arquivos Compose como se fossem uma única instalação.

## 1. Confira os requisitos

- TV e computador usando a mesma conta Stremio.
- Servidor Docker com acesso ao serviço de streaming do Stremio que contém o vídeo, geralmente na porta `11470`. Ele pode estar na TV ou em outro dispositivo: use o serviço que realmente fornece o arquivo. Outro serviço Stremio vazio não funciona.
- Um domínio HTTPS confiável para o addon e um proxy reverso ou túnel já instalado no servidor Docker. O addon não configura o domínio nem emite o certificado sozinho.
- A rede Docker `172.30.42.0/28` não pode conflitar com as suas redes. Se houver conflito, escolha uma faixa livre no `compose.yaml` e ajuste também o gateway em `allowedClients`.

Mantenha o serviço de streaming privado. Uma VM remota precisa de uma rota privada até ele; mover o container para uma VM não cria essa conexão.

## 2. Baixe e configure

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git samsung-subtitle-bridge
cd samsung-subtitle-bridge
install -d -m 700 private
mkdir -p state
cp config.example.json private/config.json
openssl rand -hex 32
```

Guarde a chave gerada em local privado. Abra `private/config.json` no seu editor e altere estes três campos:

| Campo | O que preencher |
| --- | --- |
| `engineUrl` | IPv4 e porta do serviço de streaming real, como `http://192.168.1.2:11470/`. Não use `localhost`, nome DNS, link de vídeo nem URL de addon. |
| `publicBaseUrl` | Seu endereço HTTPS, como `https://subtitles.example.com/`, sem caminho nem chave. |
| `token` | A chave hexadecimal de 64 caracteres que acabou de gerar. |

Mantenha os outros campos como estão no exemplo. `allowedClients` contém os endereços da conexão local do proxy, não os IPs públicos de todos os espectadores. `supportUrl` é apenas o link público de apoio, nunca o link privado de instalação.

O container usa UID/GID `1000:1000`. Em um sistema de arquivos Linux com permissões convencionais:

```sh
sudo chown 1000:1000 private/config.json state
sudo chmod 600 private/config.json
sudo chmod 700 state
```

Não utilize `chmod 777`. O armazenamento precisa respeitar essas permissões. Configuração privada e cache de legendas não devem ir para o Git nem para backups públicos.

## 3. Inicie o serviço

```sh
docker compose build addon
docker compose up -d --no-build addon
docker compose ps
curl --fail http://127.0.0.1:17019/health.json
```

Prossiga quando o container estiver saudável e o último comando retornar `"status":"ok"`. Isso confirma o funcionamento do serviço HTTP, não a extração de um vídeo específico.

A primeira compilação pode demorar: ela instala as dependências, compila o código, verifica os tipos e audita as dependências de produção. A suíte de testes do mantenedor fica separada e não é distribuída neste repositório. Se falhar, corrija o erro sem desativar as verificações.

## 4. Conecte o HTTPS

No proxy reverso ou túnel que já está no servidor, aponte o domínio de `publicBaseUrl` para:

```text
http://127.0.0.1:17019
```

Mantenha a porta `17019` restrita ao próprio servidor, como no Compose fornecido. Não abra a porta de streaming `11470` para a internet. Um proxy em outro container precisa de configuração de rede própria; o `127.0.0.1` dele não é o servidor.

Use certificado confiável para a TV. Desative buffer/cache do proxy nas respostas de legendas e permita respostas longas, de pelo menos 330 segundos no proxy de origem. Outros intermediários podem ter limites próprios. Evite registrar os caminhos privados das URLs nos logs, pois contêm a chave.

Confira `https://SEU_DOMINIO/health.json`. Deve retornar a mesma resposta de saúde por HTTPS válido. Não ignore erros de certificado.

## 5. Instale no Stremio

1. No computador, abra `https://SEU_DOMINIO/SUA_CHAVE/configure`, substituindo os dois campos no seu navegador.
2. Clique em **Instalar no Stremio** e confirme a instalação no aplicativo oficial.
3. Na TV, entre na mesma conta e escolha **Sincronizar addons**.
4. Reabra o vídeo e selecione a legenda embarcada do idioma desejado marcada **Completa**.

A primeira extração pode levar minutos. O addon oferece a faixa completa e aguarda o preparo terminar. Uma prévia já carregada em uma versão anterior não cresce sozinha: selecione **Completa** uma vez ou reabra o vídeo.

Não publique o link do manifesto no catálogo da comunidade. Quem tiver sua chave poderá acessar as legendas preparadas e o status desta instalação.

## Rota rápida

Ao selecionar a legenda, o serviço procura primeiro um SRT/ASS separado que corresponda à faixa e ao vídeo no mesmo torrent. Sem correspondência segura ou se a leitura falhar, extrai do MKV. Não precisa editar a configuração nem instalar outro addon. Consulte [regras, nomes aceitos e limites](FAST-PATH.pt-BR.md).

## Atualizar sem reinstalar

As melhorias publicadas no servidor chegam aos clientes nas próximas consultas. Não é necessário reinstalar o Stremio nem o addon. Mudanças no manifesto podem exigir sincronizar os addons e reabrir o vídeo. A troca de domínio ou chave exige atualizar o link de instalação.

Antes de atualizar o servidor, faça um backup consistente e preserve a imagem atual. Os comandos abaixo valem para o Compose único e a imagem local fornecidos pelo projeto. Se você usa arquivos extras ou variáveis de ambiente, preserve-os também.

```sh
stamp="$(date +%Y%m%d-%H%M%S)"
backup="../ssb-backups/$stamp"
rollback_image="samsung-subtitle-bridge:rollback-$stamp"
sudo install -d -m 700 "$backup"
docker image tag "$(docker inspect --format '{{.Image}}' samsung-subtitle-bridge)" "$rollback_image"
printf '%s\n' "$rollback_image" | sudo tee "$backup/image.txt" >/dev/null
git rev-parse HEAD | sudo tee "$backup/source-commit.txt" >/dev/null
docker compose stop addon
sudo tar -czf "$backup/state.tar.gz" private state compose.yaml
sudo gzip -t "$backup/state.tar.gz"
docker compose start addon
```

Execute cada comando em ordem e confira se terminou sem erro. Se a validação do backup falhar, reinicie o serviço existente e interrompa a atualização. O backup contém sua chave e suas legendas: mantenha-o privado.

Teste a restauração em pasta isolada antes de trocar a imagem:

```sh
restore="$backup/restore-check"
sudo install -d -m 700 "$restore"
sudo tar -xzf "$backup/state.tar.gz" -C "$restore"
sudo test -s "$restore/private/config.json"
```

Leia as mudanças da versão desejada, preserve suas alterações locais e então atualize:

```sh
git pull --ff-only
docker compose build addon
docker compose up -d --no-deps --no-build addon
docker compose ps
curl --fail http://127.0.0.1:17019/health.json
```

Não publique se o pull ou a compilação falhar. Confira o HTTPS e uma legenda real na TV depois da troca. Não é necessário reiniciar o Docker inteiro.

### Voltar à versão anterior

Para uma atualização compatível, sem migração de dados:

```sh
rollback_image="$(sudo cat "$backup/image.txt")"
SSB_IMAGE="$rollback_image" docker compose up -d --no-deps --no-build addon
docker compose ps
```

Isso troca somente a imagem do addon, mantendo os dados atuais. Revalide saúde, HTTPS e reprodução. Não restaure automaticamente dados antigos nem chaves revogadas. Versões que alterem o formato dos dados precisam de um plano próprio de migração e reversão antes da publicação.

Cada atualização preserva uma tag de rollback própria, registrada em `image.txt`. Em outro terminal, defina `backup` com a pasta da cópia que deseja usar antes de ler esse arquivo. Não sobrescreva tags nem apague imagens ou backups durante a recuperação.
