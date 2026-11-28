package io.github.tyanochkuby.uifixture;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;

public class PhotoProvider extends ContentProvider {
    static final String AUTHORITY = "io.github.tyanochkuby.uifixture.photos";
    static final int[] COLORS = {Color.BLUE, Color.GREEN, 0xff008800};

    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "image/png"; }
    @Override public Cursor query(Uri uri, String[] p, String s, String[] a, String o) { return null; }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues v, String s, String[] a) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String s, String[] a) { throw new UnsupportedOperationException(); }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        int index = "lake".equals(name) ? 0 : "park".equals(name) ? 1 : -1;
        if (!"r".equals(mode) || index < 0) throw new FileNotFoundException();
        File file = new File(getContext().getCacheDir(), name + ".png");
        Bitmap bitmap = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888);
        try (FileOutputStream output = new FileOutputStream(file)) {
            bitmap.eraseColor(COLORS[index]);
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, output);
        } catch (IOException error) {
            throw new FileNotFoundException(error.getMessage());
        } finally {
            bitmap.recycle();
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }
}
