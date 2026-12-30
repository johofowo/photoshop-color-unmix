# How to use Color Unmix (16-bit fork)

Color Unmix turns a flat background color, such as studio white, into real transparency. Soft shadows, soft edges and color reflections stay as see-through pixels, so you can place the image on a new background.

It does not find the subject for you. It works best on photos with one flat, even background color.

**Contents**

1. [Install the plugin](#1-install-the-plugin)
2. [Check your document](#2-check-your-document)
3. [Remove a background color](#3-remove-a-background-color)
4. [Preview before you run](#4-preview-before-you-run)
5. [Change the shadow's color](#5-change-the-shadows-color)
6. [Turn transparency into a layer mask](#6-turn-transparency-into-a-layer-mask)
7. [Combine a product cutout with its shadow](#7-combine-a-product-cutout-with-its-shadow)
8. [If something doesn't work](#8-if-something-doesnt-work)

## 1. Install the plugin

You need Photoshop 24.2 or later and the Creative Cloud desktop app.

1. Get the `.ccx` installer file from the person who shared the plugin, or from the [GitHub Releases page](https://github.com/johofowo/photoshop-color-unmix/releases/latest).
2. Double-click the `.ccx` file. The Creative Cloud app opens.
3. Adobe warns that the plugin isn't verified. If you trust the person who sent it, click **Install locally**, then **OK**.
4. Open Photoshop and choose **Plugins > Color Unmix Transparency (16-bit fork) > Color Unmix (16-bit fork)**. If it isn't there, restart Photoshop.

You can keep the original Color Unmix plugin installed. This one has a separate name.

**To update:** download the newer `.ccx` file and double-click it.

## 2. Check your document

Click **Document** at the top of the panel to see the color mode, bit depth and selected layer. If the document or layer can't be used, an orange **!** appears next to **Document**. Open it to see the reason.

| Feature | 8-bit RGB | 16-bit RGB | 32-bit, or not RGB |
| --- | --- | --- | --- |
| Run Color Unmix | Yes | Yes (experimental) | No |
| Live Preview | Yes | Yes (shown in 8-bit) | No |
| Shadow Color on an unmixed layer | Yes | Yes (experimental) | No |
| Product + Shadow | Yes | No | No |

To change a document, first make a copy with **Image > Duplicate**. Then use **Image > Mode > RGB Color** or **Image > Mode > 8 Bits/Channel**. Work on a copy because converting to 8-bit loses precision.

The layer you use must be an unlocked pixel layer. If your photo is a locked Background layer, click its lock icon in the Layers panel.

## 3. Remove a background color

1. In the Layers panel, select the photo layer.
2. Under **Target color**, enter the background color you want to remove. White (`#FFFFFF`) is the default. You can:
   - type a hex color,
   - type R, G and B values from 0 to 255, or
   - sample the background with Photoshop's Eyedropper tool, then click **Use FG**.
3. Open **Tolerance** and choose how close a color must be to count as background.
   - Start at **0%**, which removes only the exact color completely.
   - If a faint haze remains, raise it a little at a time.
   - If shadows or pale parts of the product start to disappear, lower it.
4. Click **Run Color Unmix**.
5. Hide the original photo layer to see the result.

The result is a new layer with `_unmix` added to its name. Your original layer is not changed.

Pale areas of the product may also become partly see-through. To keep the product solid, place a cutout of it above the unmixed layer, or use [Product + Shadow](#7-combine-a-product-cutout-with-its-shadow).

## 4. Preview before you run

1. Select the photo layer and set the target color and tolerance.
2. Click **Live preview** to open it.
3. Choose a background: **White**, **Gray**, **Black** or **Custom**.
4. Click a point in the **Fit** view to see it at **100%**. Click **Fit** to go back.

The preview doesn't change your document. It doesn't show Shadow Color for a single layer.

## 5. Change the shadow's color

Shadows often pick up color from the product or its surroundings. **Shadow Color** sets how much of that color to keep.

1. Select a layer you already unmixed.
2. Open **Shadow Color** and move the slider.
   - **100%** keeps the original color.
   - **50%** keeps about half of it.
   - **0%** makes it neutral gray.
3. Click **Apply to selection**.

The recolored version appears on a new layer above the unmixed one, with a name such as `photo_unmix [Shadow color 50%]`. The unmixed layer is hidden so the shadow doesn't show twice.

**To change it later:** select either layer, move the slider, and click **Apply to selection** again. It always starts from the unmixed layer, so you can go back to 100% without losing color.

- Keep the unmixed layer directly below the recolored one, and don't rename either.
- Don't paint on the recolored layer. The next change replaces its pixels.
- Everything on the layer is recolored, including the product if it is there.
- If a shadow looks like a pale glow on a dark background, lower that layer's opacity.

## 6. Turn transparency into a layer mask

1. Select an unmixed layer that has no layer mask.
2. Click **Mask from transparency**.

Photoshop makes a layer mask from the layer's transparency, which you can then edit like any other mask.

## 7. Combine a product cutout with its shadow

**Product + Shadow** puts a solid product cutout on top of the see-through shadow recovered from the original photo. It does the unmixing itself, so you don't need to run Color Unmix first. The document must be **8-bit RGB**.

**Make the cutout**

1. Select the original photo layer and press **Ctrl+J** (**Cmd+J** on Mac) to duplicate it. Don't move the copy.
2. With the copy selected, choose **Select > Subject**. Adjust the selection so it includes the product but not its shadow.
3. Click **Add layer mask** at the bottom of the Layers panel. This masked copy is your cutout.

**Build the group**

4. Set the **Target color** to the photo's background color, and set the **Tolerance**.
5. Open **Product + Shadow** in the panel.
6. Select the original photo layer, then click **Set original photo**.
7. Select the cutout layer, then click **Set product cutout**.
8. Click **Create Product + Shadow**.

If the button is gray, the message above it says what to fix. Both layers must:

- be unlocked pixel layers outside any group,
- use Normal blending with 100% Opacity and 100% Fill, and
- not be linked or part of a clipping mask.

The new group is named **Product + Shadow**. Your original layers move into a hidden group.

**Adjust its shadow color**

9. Select the **Product + Shadow** group.
10. Open **Shadow Color**, move the slider, and click **Apply to selection**.

Don't rename, add or remove layers inside the group, and leave its hidden layer locked. Otherwise Shadow Color can't recognize the group.

## 8. If something doesn't work

Messages appear at the bottom of the panel or inside the section you are using.

| What you see | What to do |
| --- | --- |
| An orange **!** next to **Document**, or **Run Color Unmix** is gray | Open **Document** to see the reason. |
| **Apply to selection** is gray | Read the note below the button. |
| The panel shows the wrong layer or document | Open **Document** and click **Refresh**. |
| Nothing seems to change after running | Hide the original photo layer. It is still visible under the result. |
| A faint haze remains | Raise **Tolerance** slightly and run it again on the original photo. |
| The shadow looks too dark | Check that only one version of the shadow layer is visible. |
| "Photoshop is busy" | Close any open dialog and finish any text edit, crop or transform. |
| "Photoshop failed while…" on a 16-bit file | Try a copy set to **Image > Mode > 8 Bits/Channel**. |
| A layer is still hidden after Undo | Click its eye icon in the Layers panel. |

To stop a long run, press **Esc**. The panel should say "Cancelled."

## Credits

Color Unmix was created by T. Podroushnyack. This is a modified copy of the [original plugin](https://github.com/dunkel-Stern/photoshop-color-unmix), shared under the license in [LICENSE](LICENSE).
