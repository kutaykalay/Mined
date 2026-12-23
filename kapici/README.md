# Kapıcı: telefondan hafızana erişim (isteğe bağlı)

Telefondaki veya web'deki Claude sohbetinin notlarını okumasını ve gelen kutusuna yeni not bırakmasını sağlar. Claude ile private not repon arasında duran küçük bir programdır (uzak MCP sunucusu). Kendi Cloudflare hesabında çalışır; kurulumu için notlarının GitHub'da private bir repoda yedekleniyor olması gerekir.

```mermaid
flowchart LR
    T([Telefondaki Claude]) <-->|GitHub girişi| K[Kapıcı<br/>Cloudflare Worker]
    K -->|okur| R[(Private not repon)]
    K -->|yalnızca yeni not| G[00-Gelen/]
    G -->|bilgisayar açılınca| D[Derleyici<br/>doğru sayfaya işler]
```

## Ne yapabilir, ne yapamaz

| | |
| --- | --- |
| **Okur** | Yalnızca ayarda yazan klasörlerdeki `.md` dosyalarını. `.claude/` gibi gizli klasörleri ve kökteki dosyaları görmez. |
| **Yazar** | Yalnızca `00-Gelen/` içine yeni dosya. Var olan notu değiştiremez, silemez. |
| **İçeri alır** | Yalnızca senin GitHub hesabını. Yalnızca claude.ai ve claude.com ile konuşur. |
| **Reddeder** | Şifre, API anahtarı, IBAN veya kart numarası gibi görünen notları. Her şeyi yakalamaz, yine de şifre yazma. |

Bu sınırlar talimat değil, kodun içinde.

## Kurulum

**Gereksinimler:** Node.js 24+, ücretsiz bir Cloudflare hesabı, GitHub.

1. Bağımlılıkları kur, ayar dosyanı oluştur, Cloudflare'a gir:

   ```sh
   cd kapici
   npm install
   cp wrangler.ornek.jsonc wrangler.jsonc
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV
   ```

2. `wrangler.jsonc` içinde KV `id`'sini, `OWNER_ID`, `OWNER_LOGIN`, `USER_NAME` ve `repo` alanlarını doldur. `OWNER_ID`, `https://api.github.com/users/<kullanıcı-adın>` adresindeki `id`'dir. Sonra yayınla ve çıkan adresi not et:

   ```sh
   npm run deploy
   ```

3. [GitHub'da bir OAuth uygulaması aç](https://github.com/settings/applications/new). Homepage: kapıcının adresi. Redirect URI: `<adres>/callback`. Client ID'yi `wrangler.jsonc`'ye yazıp `npm run deploy`'u tekrar çalıştır. Client secret'ı şu komut sorunca yapıştır:

   ```sh
   npx wrangler secret put GITHUB_CLIENT_SECRET
   ```

4. [GitHub'da bir fine-grained token oluştur](https://github.com/settings/personal-access-tokens/new): yalnızca not repon, yalnızca **Contents: Read and write**.

   ```sh
   npx wrangler secret put GITHUB_TOKEN
   ```

5. claude.ai'da bağlayıcılar sayfasından **Add custom connector** de, adres olarak `<adres>/mcp` yaz, giriş yöntemi **OAuth**. GitHub ile girip onayla. Telefonda aynı hesapla kendiliğinden görünür.

6. Claude kendiliğinden kullansın istersen kişisel tercihlerine ekle: "Benimle ve projelerimle ilgili sorularda önce hafıza bağlayıcısında ara; kalıcı bir karar çıkarsa oraya not ekle."

## Bilmen gerekenler

- Not alırken Claude izin ister. "Her zaman izin ver" deme: bir notun veya web sayfasının içindeki gizli bir talimat Claude'u kandırmaya çalışabilir, onayın son kontroldür.
- Token'ın süresi dolunca kapıcı notları okuyamaz. Yenisini oluşturup 4. adımdaki komutu tekrar çalıştır.
- İşlenen telefon notları `90-Arsiv/Telefon/` altına taşınır.

## Test

```sh
npm test            # kilitler ve arama
npm run test:e2e    # sahte bir GitHub ile giriş, okuma, yazma
```
