# Instalar com o Script

[Início](README.pt-BR.md) | [English](SETUP.md) | [Instalação manual](HOSTED.pt-BR.md)

O script configura o Community no seu próprio servidor Linux. Gera as chaves privadas, compila a imagem, sobe somente esse serviço, confere a saúde e cria a primeira instalação privada do Stremio. Não instala Docker, não muda DNS/firewall e não configura o proxy reverso existente.

## Requisitos

- Linux ARM64 (`aarch64`) ou x86-64 (`amd64`, Intel/AMD), Python 3.11+, Docker Engine e Docker Compose.
- Pelo menos 8 GiB livres para compilação e dados. Compilar pode exigir mais memória que o limite de 1 GiB do serviço em execução.
- Checkout em armazenamento que respeite permissões Unix. FAT/exFAT e montagens NTFS permissivas são recusados para configuração e dados privados.
- Um domínio seu e um proxy HTTPS confiável, configurados separadamente conforme o manual.

ARM de 32 bits e x86 de 32 bits não são suportados. Docker não converte qualquer binário nativo entre arquiteturas. As imagens oficiais fixadas têm variantes ARM64 e AMD64; o motor é compilado para a plataforma local. Docker remoto e emulação entre arquiteturas são recusados.

**Beta limitada:** leia [SECURITY.md](../SECURITY.md), incluindo a correção nativa, os avisos de manutenção e os limites de hospedagem. O instalador exige confirmação explícita e nunca abre cadastro público nem envia um manifesto ao catálogo.

## Instalar

Clone o repositório e revise `setup.py` antes de executar. Não use instalador remoto por pipe em um terminal root. Troque `subtitles.example.com` por um domínio que você controla.

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git
cd samsung-subtitle-bridge-community
sudo python3 setup.py check
sudo python3 setup.py install --domain subtitles.example.com --accept-experimental
```

O progresso aparece por etapas. Chaves e URLs privadas de instalação não são impressas. Convite, configuração e páginas privadas ficam em `private/`; cada instalação tem sua própria chave. Não publique nem envie essa pasta ao Git.

O serviço escuta somente em `127.0.0.1:17020`. Siga [as instruções de HTTPS](HOSTED.pt-BR.md#2-conectar-o-https) e depois confira:

```sh
sudo python3 setup.py check-https
sudo python3 setup.py status
```

A conferência valida TLS, recusa redirecionamentos e exige 404 nos caminhos de administração/métricas antes de consultar o manifesto privado. Não testa a renderização na TV. Serviço local saudável ainda não significa instalação HTTPS pronta.

Transfira a página HTML privada gerada por um canal administrativo seguro e abra no computador com Stremio. Confirme a instalação, use a mesma conta na TV Samsung e sincronize os addons. Nunca coloque esse HTML ou seu link em um site público.

## Outras Instalações

```sh
sudo python3 setup.py create-installation --language eng
```

Isso gera uma nova página/chave privada, sem reutilizar a chave de outro usuário. É uma operação do administrador, não um cadastro público aberto. Permissões e cotas continuam por instalação; o cache da mesma mídia pública pode ser reutilizado com autorizações separadas.

Executar `install` novamente preserva chaves e configuração. O script não substitui instalação manual, não assume um container de outro projeto e não atualiza uma imagem em uso silenciosamente. Conflitos de rede/porta interrompem o preparo sem parar o serviço conflitante.

## Backup Criptografado e Atualização

Instale `age` pelo seu sistema e informe um arquivo existente de destinatários/chaves públicas. Guarde a chave privada de recuperação em outro lugar seguro.

```sh
sudo python3 setup.py backup --recipient /caminho/recipients.txt --backup-directory /caminho/backups-criptografados
```

O backup exige fila ociosa, para brevemente só esse serviço, criptografa diretamente e reinicia/confere o serviço mesmo se a criptografia falhar. A imagem anterior recebe uma tag de recuperação. Pedaços temporários do torrent são descartáveis e ficam fora da cópia. Criar o backup **não** comprova restauração: teste a descriptografia e a restauração isolada antes de atualizar.

A atualização é separada de propósito. Para instalações gerenciadas pelo script, mantenha este nome de projeto ao seguir o [manual de backup/atualização/reversão](HOSTED.pt-BR.md#4-medir-e-atualizar):

```sh
export COMPOSE_PROJECT_NAME=samsung-subtitles-community
```

Depois de revisar e validar uma atualização manual com dados compatíveis, registre a imagem para que os próximos comandos reconheçam a versão nova:

```sh
sudo python3 setup.py adopt-image --accept-reviewed-image
```

Isso confere o container gerenciado, sua saúde, usuário e os mesmos volumes de dados/configuração; não publica nada. Nunca restaure um banco antigo sobre dados recentes nem ressuscite chaves revogadas. Nada é removido por limpeza automática.
