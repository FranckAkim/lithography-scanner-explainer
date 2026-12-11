# How a lithography scanner prints a chip

An interactive 3D explainer of a dual-stage ArF immersion step-and-scan lithography scanner, drawn like an engineering sheet.

**Live page: https://franckakim.github.io/lithography-scanner-explainer/**

![The scanner exposing a wafer while the second stage measures the next one](preview.jpg)

## What it shows

- **Step-and-scan exposure.** Each field runs through three phases: the stages run up into sync, the laser exposes the field through the slit, then the wafer steps to the next field. Scan direction flips every field.
- **4:1 reduction.** The reticle stage moves four times as far as the wafer stage, in the opposite direction, and the printed pattern lands four times smaller and turned 180 degrees.
- **Dual stage.** While one wafer is exposed, the second stage reads six alignment marks and sweeps under the level sensor to build a height map. After the last field the stages swap.
- **Focus.** During exposure the stage follows the measured height map.
- **Throughput.** Laser power sets scan speed at a fixed 30 mJ/cm² dose, and the page reports wafers per hour.

You can pause, step one phase at a time, scrub the field chart, orbit the camera and change the laser power.

## Simplifications

Run-up and step times are fixed (15 ms and 45 ms), the stage swap is sped up, fields are drawn 1.4x real size, and the height map and focus motion are exaggerated so they can be seen. The 4:1 ratio, image flip, serpentine scan order and dose/speed relationship are kept as in a real tool.

## Run it locally

No build step. Serve the folder with any static server, for example:

```bash
python -m http.server 8000
```

then open http://localhost:8000/.

## Credits

Built by [Franck Nangomoko](https://github.com/FranckAkim), former photolithography process engineer, using the [Inkworks](https://github.com/Moh4696/inkworks-skill) agent skill by exploraX (MIT). 3D rendering by [three.js](https://threejs.org/) (MIT).
