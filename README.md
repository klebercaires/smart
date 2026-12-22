# Casa Inteligente

Painel web para uma casa inteligente com ESP32: fechadura Bluetooth e sensores de ambiente.

Esta é a versão para acesso de fora de casa. Ela conversa com a placa por MQTT sobre WebSocket seguro,
com os comandos cifrados de ponta a ponta. Não há senhas nem chaves neste repositório: os dados de
conexão são informados em cada aparelho.

Inclui o [MQTT.js](https://github.com/mqttjs/MQTT.js) (ver `mqtt.LICENSE.md`).
