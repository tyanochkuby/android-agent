package io.github.tyanochkuby.uifixture;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.widget.CheckBox;

import java.util.ArrayList;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

public class FixtureActivity extends Activity {
    // Longer than the 200 characters a short label keeps, like an expanded video description.
    static final String LONG_TEXT;

    static {
        StringBuilder text = new StringBuilder("Station notes: ");
        for (int line = 0; line < 8; line++) text.append("platform changes are announced on the departure boards. ");
        LONG_TEXT = text.toString();
    }

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout screen = new LinearLayout(this);
        screen.setOrientation(LinearLayout.VERTICAL);
        if (getPackageName().endsWith(".secure")) {
            Button action = new Button(this);
            action.setText("Public action");
            action.setAllCaps(false);
            action.setOnClickListener(view -> action.setText("Action ran"));
            screen.addView(action);
            setContentView(screen);
            if (getIntent().getBooleanExtra("deferProtection", false)) {
                screen.postDelayed(() -> getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE), 6000);
            } else {
                getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            }
            return;
        }

        EditText query = new EditText(this);
        query.setSingleLine();
        query.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        query.setHint("Search stations");
        screen.addView(query);

        Button result = new Button(this);
        result.setText("Central Station");
        result.setAllCaps(false);
        result.setEnabled(false);
        screen.addView(result);

        Button search = new Button(this);
        search.setText("Search stations");
        search.setAllCaps(false);
        search.setOnClickListener(view -> result.setEnabled("Central".contentEquals(query.getText())));
        screen.addView(search);

        query.setOnEditorActionListener((view, action, event) -> {
            if (action != EditorInfo.IME_ACTION_SEARCH) return false;
            result.setEnabled("Central".contentEquals(view.getText()));
            return true;
        });

        result.setOnClickListener(view -> {
            TextView details = new TextView(this);
            details.setText("Destination: Central Station");
            screen.removeAllViews();
            screen.addView(details);
            TextView notes = new TextView(this);
            notes.setText(LONG_TEXT);
            screen.addView(notes);
            Button leave = new Button(this);
            leave.setText("Open Settings");
            leave.setAllCaps(false);
            leave.setOnClickListener(button -> startActivity(new Intent(Settings.ACTION_SETTINGS)));
            screen.addView(leave);
        });
        Button photos = new Button(this);
        photos.setText("Sample photos");
        photos.setAllCaps(false);
        photos.setOnClickListener(view -> showPhotos(screen));
        screen.addView(photos);
        Button secure = new Button(this);
        secure.setText("Open secure fixture");
        secure.setAllCaps(false);
        secure.setOnClickListener(view -> startActivity(new Intent()
            .putExtra("deferProtection", true)
            .setClassName(getPackageName() + ".secure", FixtureActivity.class.getName())));
        screen.addView(secure);
        setContentView(screen);
    }

    private void showPhotos(LinearLayout screen) {
        screen.removeAllViews();
        TextView heading = new TextView(this);
        heading.setText("Sample photos");
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        screen.addView(heading);
        Button stay = new Button(this);
        stay.setText("Stay on this page");
        stay.setAllCaps(false);
        stay.setOnClickListener(view -> {});
        screen.addView(stay);
        String[] labels = {"Lake", "Park", "Park copy"};
        String[] ids = {"lake", "park", "park-copy"};
        CheckBox[] tiles = new CheckBox[labels.length];
        for (int i = 0; i < labels.length; i++) {
            CheckBox tile = new CheckBox(this);
            tile.setText(labels[i]);
            tile.setBackgroundColor(PhotoProvider.COLORS[i]);
            tile.setOnLongClickListener(view -> {
                tile.setChecked(true);
                return true;
            });
            tiles[i] = tile;
            screen.addView(tile);
        }
        Button preview = new Button(this);
        preview.setText("Preview share");
        preview.setAllCaps(false);
        preview.setOnClickListener(view -> {
            ArrayList<Uri> images = new ArrayList<>();
            ArrayList<String> names = new ArrayList<>();
            for (int i = 0; i < tiles.length; i++) {
                if (tiles[i].isChecked()) {
                    images.add(Uri.parse("content://" + getPackageName() + ".photos/" + ids[i]));
                    names.add(labels[i]);
                }
            }
            screen.removeAllViews();
            TextView summary = new TextView(this);
            summary.setText("Share preview: " + String.join(", ", names));
            screen.addView(summary);
            if (!names.equals(java.util.Arrays.asList("Lake", "Park"))) return;
            Button chooser = new Button(this);
            chooser.setText("Open Sharesheet");
            chooser.setAllCaps(false);
            chooser.setOnClickListener(button -> {
                Intent send = new Intent(Intent.ACTION_SEND_MULTIPLE)
                    .setType("image/png")
                    .putParcelableArrayListExtra(Intent.EXTRA_STREAM, images)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(Intent.createChooser(send, null));
            });
            screen.addView(chooser);
        });
        screen.addView(preview);
    }
}
