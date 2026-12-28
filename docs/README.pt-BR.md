# Samsung Subtitle Bridge Community

Legendas self-hosted para o Stremio original nas TVs Samsung. Converte faixas de texto embarcadas compatíveis em arquivos SRT externos completos, sem modificar o aplicativo nem o firmware da TV.

[English](../README.md) | [Como usar](COMO-USAR.md) | [Instalar](SETUP.pt-BR.md) | [Segurança](../SECURITY.md)

<a href="https://buymeacoffee.com/hey_leao"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Apoie o Samsung Subtitle Bridge Community" width="240"></a>

## Instalar no Seu Servidor

1. Execute o [script de instalação](SETUP.pt-BR.md) no seu servidor.
2. Abra a página privada gerada e confirme a instalação no Stremio do computador.
3. Use a mesma conta na TV, sincronize os addons e selecione uma legenda marcada **Completa**.

Requer Linux ARM64 ou x86-64, Python 3.11+, Docker Compose e HTTPS confiável. O motor torrent incluído não depende do IP da TV, de debrid pago nem de GPU.

## Privacidade

- Cada instalação tem chave, preferências, cotas e permissões de legenda próprias. A chave de uma instalação não libera as legendas de outra.
- Legendas da mesma mídia pública podem reutilizar o cache, mas o acesso exige a permissão própria de cada instalação. Não é um cofre de mídia privada.
- Mantenha links de instalação, configuração e credenciais em segredo. Nunca publique um manifesto com chave no catálogo público.

## Compatibilidade

Somente legendas de texto em MKVs indexados; sem legendas em imagem, OCR ou tradução. Só a faixa solicitada é extraída. Um SRT/ASS correspondente no mesmo torrent tem prioridade; caso contrário, a extração usa o MKV. O tempo da primeira carga depende da origem.

**Beta limitada:** ringbuf está fixado na versão estável 0.6.0. Consulte a [auditoria nativa e os avisos de manutenção restantes](../SECURITY.md#native-dependency-status); hospedagem pública irrestrita ainda exige validação separada.

[Problemas comuns](TROUBLESHOOTING.pt-BR.md) | [Relatar um problema](https://github.com/heyleao/samsung-subtitle-bridge-community/issues) | [Licença MIT](../LICENSE)

Projeto independente, sem vínculo com Samsung ou Stremio. Use somente conteúdo que você tem autorização para acessar. Doações são opcionais.
