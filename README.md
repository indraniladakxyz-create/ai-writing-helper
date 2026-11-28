# AI Writing Helper: deploy for free on Vercel

1. Create a NEW Gemini API key at https://aistudio.google.com/apikey
   (never paste it into any file or into a chat).
2. Create a free account at https://vercel.com and install the CLI:  npm i -g vercel
3. In this folder run:  vercel
   (accept the defaults)
4. Add your key privately:  vercel env add GEMINI_API_KEY
   (paste the key when asked; choose Production)
5. Deploy to the public:  vercel --prod
6. Share the URL Vercel gives you. Done!

Files:
- index.html      the web page everyone sees (contains NO key)
- api/generate.js the backend that holds the key and calls Gemini
