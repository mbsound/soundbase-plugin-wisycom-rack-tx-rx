# Wisycom Rack Tx Rx for SoundBase

A SoundBase plugin for Wisycom's rack receivers and rack RF power amplifier: the MRK980, MRK960, MRK950 and
MRK920 receivers and the MPA221 amplifier.

The Wisycom antenna combiners and splitters are in the Wisycom Antenna Devices plugin and the RF over fiber
units in the Wisycom RFoF plugin. The MTK952, MTK982, MCR54 and MRK16 are supported by SoundBase itself.

## Supported units

| Unit | Card | Connection |
|---|---|---|
| MRK980 | one card per receiver: RF A and B, link margin and deviation bars; antenna, output, over-deviation and PLL alarm lights; noise squelch, bandwidth, memory channel, compander and the transmitter's battery | Ethernet |
| MRK960, MRK950 | one card per receiver: RF A and B and deviation bars with the antenna and over-deviation lamps above them; LINE, COM and GPI lights; channel, group, noise reduction system, panel lock and the transmitter's battery. Receivers chained behind a unit are found with it | Ethernet |
| MRK920 | one card per receiver module (eight): RF A and B and deviation bars; antenna, LINE, COM, TSQ, DET, GPI and over-deviation lights; memory channel, panel lock and the transmitter's battery | Ethernet |
| MPA221 | one card per amplifier channel: forward and reflected power bars; output power, SWR and temperature; ON, PRI, SEC and lock lights; the alarm state and the last error | Ethernet |

Each unit's settings are in its settings dialog.

## Connecting

Units on the local network are found automatically. A unit on another subnet can be added by its IP address
(data port 2101).

MRK920 racks are found by a search of their own, which is off by default: turn on **Search for MRK920 racks**
in the plugin settings. That search cannot tell whether another controller is connected to a rack, so leave it
off while one is.

A Wisycom unit takes one controller at a time. Add each unit in one place only: here or in Wisycom Manager.
The plugin takes up only the units that announce themselves as one of the products above, so it can run beside
the other Wisycom plugins.

## Trying it with nothing attached

Turn on **Simulated units** in the plugin settings: one simulated unit appears for every product.

## Development

```sh
npm install
npm test
npm run doctor
npm run manifest
npm run smoke
```

## License

MIT
