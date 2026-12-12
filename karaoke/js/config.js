// Configuración de la aplicación. Edita este archivo (ver README).
export const CONFIG = {
  // Pega aquí la configuración web de tu proyecto de Firebase (Realtime Database).
  // Con null, la app funciona en modo local: pantalla y "celulares" como pestañas del mismo navegador.
  firebase: null,
  /* Ejemplo:
  firebase: {
    apiKey: '...',
    authDomain: 'TU-PROYECTO.firebaseapp.com',
    databaseURL: 'https://TU-PROYECTO-default-rtdb.firebaseio.com',
    projectId: 'TU-PROYECTO',
    appId: '...',
  },
  */

  // Opcional: llave de YouTube Data API v3 para buscar el video de karaoke de cada canción.
  // Restríngela a tu dominio en Google Cloud. Sin llave, la pantalla te pide pegar el enlace una sola vez por canción.
  youtubeApiKey: '',
};
