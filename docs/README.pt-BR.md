# Samsung Subtitle Bridge

Legendas embarcadas para o Stremio original nas TVs Samsung, entregues como arquivos SRT externos. Sem modificar o aplicativo nem o firmware da TV.

[English](../README.md) | [Instalar com Docker](INSTALL.pt-BR.md) | [Servidor independente](HOSTED.pt-BR.md) | [Segurança](../SECURITY.md)

<a href="https://buymeacoffee.com/hey_leao"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Apoie o Samsung Subtitle Bridge no Buy Me a Coffee" width="240"></a>

## O que ele faz

- Extrai faixas de texto ASS, SSA, SRT e WebVTT de arquivos MKV compatíveis.
- Mostra os idiomas que realmente existem no arquivo; não traduz legendas.
- Converte o texto em SRT, remove códigos de formatação incompatíveis e guarda o resultado para reutilização.
- Preserva o Stremio original, sua conta e os outros addons.

**Beta para instalação própria.** A reprodução em português foi confirmada em uma TV Samsung. A compatibilidade depende do arquivo e do player; nem todo MKV é suportado.

## Antes de começar

Você precisa de um servidor Linux com Docker Compose, um endereço HTTPS confiável acessível pela TV e acesso desse servidor ao serviço de streaming do Stremio que contém o vídeo exato em reprodução.

O modo padrão usa um serviço de streaming configurado, que deve permanecer privado. O novo [modo independente](HOSTED.pt-BR.md) usa torrent sem IP da TV ou debrid pago. É experimental, voltado a administradores e exige convite; ainda não é um serviço público aberto.

Não precisa de GPU. O bridge processa o texto das legendas, sem converter o vídeo.

## Comece aqui

1. [Instale o serviço com Docker](INSTALL.pt-BR.md).
2. Abra sua página privada de instalação e instale o addon no Stremio do computador.
3. Use a mesma conta no Stremio da TV e sincronize os addons.
4. Reabra o vídeo e selecione a legenda embarcada do idioma desejado marcada **Completa**.

Guarde o link de instalação. Ele contém uma chave de acesso e não deve ser enviado ao catálogo público nem aparecer em fotos ou chamados de suporte.

## Legenda completa

A lista normal oferece somente **Completa**, com toda a faixa extraída. A primeira extração ainda pode levar minutos; o cache é muito mais rápido. A requisição aguarda a faixa inteira, em vez de entregar um começo que termine no meio da reprodução.

Listar idiomas lê somente os metadados do vídeo, sem extrair legendas. A extração começa quando o player solicita a faixa selecionada. Somente essa faixa é preparada, sem antecipar português. Se estiver completa no cache, ela é reutilizada. O addon recebe pedidos de legenda, não os cliques do controle; a seleção automática de idioma do player também pode solicitar uma faixa.

Os links antigos de prévia continuam válidos, mas passam a aguardar a mesma faixa completa. Uma prévia já carregada na TV não pode ser substituída pelo servidor: selecione **Completa** uma vez ou reabra o vídeo. Isso não é legenda incremental ao vivo e não exige alterar o Stremio original.

## Limitações atuais

- O MKV precisa ter um índice direto de legendas. Arquivos sem esse índice ainda não são suportados.
- Somente legendas de texto; sem PGS/VobSub, OCR ou tradução.
- Fontes, animações, estilos avançados e posicionamento ASS não são preservados no SRT.
- O player original pode exigir selecionar a legenda novamente após o preparo.
- Ainda não há um serviço público compartilhado. Cada instalação própria precisa de configuração e chave individuais.

## Ajuda e apoio

O código do modo independente está disponível com instalação Docker separada, chaves individuais, permissões por instalação e cache compartilhado somente para a mesma mídia. Os testes privados incluem recusa de acesso entre instalações e revogação persistente de chaves. Há uma [pendência de segurança no motor nativo](../SECURITY.md#known-independent-engine-advisory), que impede tratá-lo como um serviço público aprovado.

As métricas locais guardam agregados por 14 dias e separam testes de uso externo, cache de extração nova e tempo de fila. Não guardam IP, nome do vídeo, credenciais ou links privados. Uma entrega HTTP não comprova reprodução na TV. Não há envio de métricas ao mantenedor.

- [Instalação, atualização e reversão](INSTALL.pt-BR.md)
- [Problemas comuns](TROUBLESHOOTING.pt-BR.md)
- [Desenvolvimento e segurança, em inglês](DEVELOPMENT.md)
- [Relatar um problema](https://github.com/heyleao/samsung-subtitle-bridge-community/issues), sem links privados, dados da conta ou vídeos protegidos por direitos autorais.

O [Buy Me a Coffee](https://buymeacoffee.com/hey_leao) ajuda na manutenção e na futura hospedagem. O apoio é opcional e não libera recursos exclusivos.

Código disponibilizado sob a licença [MIT](../LICENSE), preservando as licenças dos componentes de terceiros. Projeto independente, sem vínculo com Samsung ou Stremio. Utilize somente conteúdo que você tem autorização para acessar.
