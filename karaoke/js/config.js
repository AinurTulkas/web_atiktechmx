// Configuración de la aplicación. Edita este archivo (ver README).
export const CONFIG = {
  // Configuración web del proyecto de Firebase «Karaoke Party» (Realtime Database).
  // Con null, la app funciona en modo local: pantalla y "celulares" como pestañas del mismo navegador.
  // Esta configuración web no es un secreto; la seguridad está en las reglas de la base de datos.
  firebase: {
    apiKey: 'AIzaSyBWMFW50D6VPmdLOPfFrrSak2eshVsbzeU',
    authDomain: 'karaoke-party-7d6f1.firebaseapp.com',
    databaseURL: 'https://karaoke-party-7d6f1-default-rtdb.firebaseio.com',
    projectId: 'karaoke-party-7d6f1',
    storageBucket: 'karaoke-party-7d6f1.firebasestorage.app',
    messagingSenderId: '442201977454',
    appId: '1:442201977454:web:af2cdec965d07e6771ec7f',
    measurementId: 'G-KWR9LE9X7K',
  },

  // Opcional: llave de YouTube Data API v3 para buscar el video de karaoke de cada canción.
  // Restríngela a tu dominio en Google Cloud. Sin llave, la pantalla te pide pegar el enlace una sola vez por canción.
  youtubeApiKey: 'AIzaSyC6wM6KRxmUhCO4N-jyzNFosnAQRp7HOlY',
};
