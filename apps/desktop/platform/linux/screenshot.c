#define _POSIX_C_SOURCE 200809L

/* One explicit X11 drag selection; no files, clipboard, subprocesses or network.
 * stdout is empty on failure/cancel and contains one bounded PNG on success.
 * Exit: 0 captured, 2 cancelled (Escape/right button/timeout), 1 unavailable.
 * Build: cc -std=c11 -O2 -Wall -Wextra -Werror screenshot.c -o screenshot \
 *        $(pkg-config --cflags --libs x11 libpng)
 */
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/cursorfont.h>
#include <X11/keysym.h>
#include <png.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <time.h>
#include <unistd.h>

#define MAX_SIDE 4096
#define ATTACHMENT_MAX_SIDE 1600
#define MAX_PIXELS 8000000u
#define MAX_PNG_BYTES (5u * 1024u * 1024u)
#define SELECTION_SECONDS 60

typedef struct { int x, y, width, height; } CaptureRegion;
typedef struct { unsigned char *data; size_t length, capacity; } PngBuffer;
typedef struct { unsigned int shift; unsigned long maximum; } Channel;

static volatile sig_atomic_t cancelled;
static int x_error;

static void cancel_signal(int signal_number) { (void)signal_number; cancelled = 1; }
static int record_x_error(Display *display, XErrorEvent *event) {
    (void)display; (void)event; x_error = 1; return 0;
}
static int lost_display(Display *display) { (void)display; _Exit(1); }

static int clamp(int value, int maximum) {
    return value < 0 ? 0 : value > maximum ? maximum : value;
}

static CaptureRegion region_between(int x0, int y0, int x1, int y1, int width, int height) {
    x0 = clamp(x0, width); x1 = clamp(x1, width);
    y0 = clamp(y0, height); y1 = clamp(y1, height);
    CaptureRegion region = { x0 < x1 ? x0 : x1, y0 < y1 ? y0 : y1,
                      abs(x1 - x0), abs(y1 - y0) };
    return region;
}

static void place_border(Display *display, Window window, int x, int y,
                         int width, int height, int screen_width, int screen_height) {
    const int right = clamp(x + width, screen_width), bottom = clamp(y + height, screen_height);
    x = clamp(x, screen_width); y = clamp(y, screen_height);
    if (right <= x || bottom <= y) { XUnmapWindow(display, window); return; }
    XMoveResizeWindow(display, window, x, y, (unsigned int)(right - x), (unsigned int)(bottom - y));
    XMapRaised(display, window);
}

/* The border is outside the selected rectangle, never painted into its pixels. */
static void outline(Display *display, Window windows[4], CaptureRegion region, int width, int height) {
    place_border(display, windows[0], region.x - 2, region.y - 2, region.width + 4, 2, width, height);
    place_border(display, windows[1], region.x - 2, region.y + region.height, region.width + 4, 2, width, height);
    place_border(display, windows[2], region.x - 2, region.y, 2, region.height, width, height);
    place_border(display, windows[3], region.x + region.width, region.y, 2, region.height, width, height);
    XFlush(display);
}

static int select_region(Display *display, Window root, CaptureRegion *selected) {
    XWindowAttributes attributes;
    if (!XGetWindowAttributes(display, root, &attributes)) return 1;
    const int width = attributes.width, height = attributes.height;
    Window borders[4] = { None, None, None, None };
    Cursor cursor = XCreateFontCursor(display, XC_crosshair);
    XSetWindowAttributes style;
    memset(&style, 0, sizeof(style));
    style.override_redirect = True;
    style.background_pixel = WhitePixel(display, DefaultScreen(display));
    style.save_under = True;
    int result = 1, pointer_grabbed = 0, keyboard_grabbed = 0;
    for (int i = 0; i < 4; ++i) {
        borders[i] = XCreateWindow(display, root, 0, 0, 1, 1, 0, CopyFromParent,
            InputOutput, CopyFromParent, CWOverrideRedirect | CWBackPixel | CWSaveUnder, &style);
    }
    XSync(display, False);
    if (x_error || !cursor) goto cleanup;
    if (XGrabPointer(display, root, False, ButtonPressMask | ButtonReleaseMask | PointerMotionMask,
                     GrabModeAsync, GrabModeAsync, root, cursor, CurrentTime) != GrabSuccess) goto cleanup;
    pointer_grabbed = 1;
    if (XGrabKeyboard(display, root, False, GrabModeAsync, GrabModeAsync, CurrentTime) != GrabSuccess) goto cleanup;
    keyboard_grabbed = 1;
    struct timespec started;
    if (clock_gettime(CLOCK_MONOTONIC, &started) != 0) goto cleanup;
    int dragging = 0, anchor_x = 0, anchor_y = 0;
    result = 2;
    while (!cancelled && !x_error) {
        struct timespec now;
        if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) { result = 1; break; }
        if (now.tv_sec - started.tv_sec >= SELECTION_SECONDS) break;
        if (!XPending(display)) {
            const int fd = ConnectionNumber(display);
            if (fd < 0 || fd >= FD_SETSIZE) { result = 1; break; }
            fd_set readable;
            FD_ZERO(&readable); FD_SET(fd, &readable);
            struct timeval timeout = { 0, 100000 };
            if (select(fd + 1, &readable, NULL, NULL, &timeout) < 0 && errno != EINTR) { result = 1; break; }
            continue;
        }
        XEvent event;
        XNextEvent(display, &event);
        if (event.type == KeyPress && XLookupKeysym(&event.xkey, 0) == XK_Escape) break;
        if (event.type == ButtonPress && event.xbutton.button != Button1) break;
        if (event.type == ButtonPress && event.xbutton.button == Button1) {
            dragging = 1; anchor_x = event.xbutton.x_root; anchor_y = event.xbutton.y_root;
        } else if (event.type == MotionNotify && dragging) {
            outline(display, borders, region_between(anchor_x, anchor_y,
                event.xmotion.x_root, event.xmotion.y_root, width, height), width, height);
        } else if (event.type == ButtonRelease && event.xbutton.button == Button1 && dragging) {
            *selected = region_between(anchor_x, anchor_y, event.xbutton.x_root, event.xbutton.y_root, width, height);
            result = selected->width > 0 && selected->height > 0 ? 0 : 2;
            break;
        }
    }
cleanup:
    for (int i = 0; i < 4; ++i) if (borders[i]) XDestroyWindow(display, borders[i]);
    if (keyboard_grabbed) XUngrabKeyboard(display, CurrentTime);
    if (pointer_grabbed) XUngrabPointer(display, CurrentTime);
    if (cursor) XFreeCursor(display, cursor);
    XSync(display, False);
    return x_error ? 1 : result;
}

static void png_failed(png_structp png, png_const_charp message) { (void)message; png_longjmp(png, 1); }
static void png_warning_ignored(png_structp png, png_const_charp message) { (void)png; (void)message; }
static void png_flush_ignored(png_structp png) { (void)png; }

static void append_png(png_structp png, png_bytep bytes, png_size_t length) {
    PngBuffer *buffer = png_get_io_ptr(png);
    if (length > MAX_PNG_BYTES - buffer->length) png_error(png, "size");
    const size_t required = buffer->length + length;
    if (required > buffer->capacity) {
        size_t capacity = buffer->capacity ? buffer->capacity : 65536;
        while (capacity < required && capacity < MAX_PNG_BYTES) capacity *= 2;
        if (capacity > MAX_PNG_BYTES) capacity = MAX_PNG_BYTES;
        unsigned char *data = realloc(buffer->data, capacity);
        if (!data) png_error(png, "memory");
        buffer->data = data; buffer->capacity = capacity;
    }
    memcpy(buffer->data + buffer->length, bytes, length);
    buffer->length = required;
}

static int channel(unsigned long mask, Channel *output) {
    if (!mask) return 0;
    output->shift = 0;
    while (!(mask & 1ul)) { ++output->shift; mask >>= 1; }
    if ((mask & (mask + 1ul)) != 0) return 0;
    output->maximum = mask;
    return 1;
}

static int encode_png(XImage *image, int max_side, PngBuffer *buffer) {
    Channel channels[3];
    if (!channel(image->red_mask, &channels[0]) || !channel(image->green_mask, &channels[1]) ||
        !channel(image->blue_mask, &channels[2])) return 0;
    const int longest = image->width > image->height ? image->width : image->height;
    const int divisor = longest > max_side ? longest : max_side;
    const int scaled_width = image->width * max_side / divisor;
    const int scaled_height = image->height * max_side / divisor;
    const int width = scaled_width > 0 ? scaled_width : 1;
    const int height = scaled_height > 0 ? scaled_height : 1;
    unsigned char *row = malloc((size_t)width * 3);
    if (!row) return 0;
    png_structp png = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, png_failed, png_warning_ignored);
    if (!png) { free(row); return 0; }
    png_infop info = png_create_info_struct(png);
    if (!info) { png_destroy_write_struct(&png, NULL); free(row); return 0; }
    if (setjmp(png_jmpbuf(png))) {
        png_destroy_write_struct(&png, &info); free(row); return 0;
    }
    png_set_write_fn(png, buffer, append_png, png_flush_ignored);
    png_set_IHDR(png, info, (png_uint_32)width, (png_uint_32)height,
        8, PNG_COLOR_TYPE_RGB, PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
    png_write_info(png, info);
    for (int y = 0; y < height; ++y) {
        if (cancelled) png_error(png, "cancelled");
        for (int x = 0; x < width; ++x) {
            const unsigned long pixel = XGetPixel(image, x * image->width / width, y * image->height / height);
            for (int c = 0; c < 3; ++c) {
                const Channel ch = channels[c];
                row[(size_t)x * 3 + (size_t)c] = (unsigned char)(
                    (uint64_t)((pixel >> ch.shift) & ch.maximum) * 255u / ch.maximum);
            }
        }
        png_write_row(png, row);
    }
    png_write_end(png, info);
    png_destroy_write_struct(&png, &info); free(row);
    return 1;
}

int main(int argc, char **argv) {
    int max_side = MAX_SIDE;
    if (argc == 2 && strcmp(argv[1], "--attachment") == 0) max_side = ATTACHMENT_MAX_SIDE;
    else if (argc != 1) return 1;
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = cancel_signal;
    sigemptyset(&action.sa_mask);
    sigaction(SIGINT, &action, NULL); sigaction(SIGTERM, &action, NULL); sigaction(SIGHUP, &action, NULL);
    Display *display = XOpenDisplay(NULL);
    if (!display) { fputs("capture unavailable\n", stderr); return 1; }
    XSetErrorHandler(record_x_error); XSetIOErrorHandler(lost_display);
    const Window root = DefaultRootWindow(display);
    CaptureRegion region = { 0, 0, 0, 0 };
    int status = select_region(display, root, &region);
    XImage *image = NULL;
    PngBuffer png = { NULL, 0, 0 };
    if (status != 0 || cancelled) { if (cancelled) status = 2; goto cleanup; }
    XWindowAttributes attributes;
    if (region.width > MAX_SIDE || region.height > MAX_SIDE ||
        (uint64_t)region.width * (uint64_t)region.height > MAX_PIXELS ||
        !XGetWindowAttributes(display, root, &attributes) || attributes.visual->class != TrueColor ||
        region.x + region.width > attributes.width || region.y + region.height > attributes.height) {
        status = 1; goto cleanup;
    }
    /* Allow a compositing WM to retire the neutral outline before reading pixels. */
    struct timespec settle = { 0, 150000000 };
    while (nanosleep(&settle, &settle) < 0 && errno == EINTR && !cancelled) {}
    if (cancelled) { status = 2; goto cleanup; }
    XSync(display, False);
    if (x_error) { status = 1; goto cleanup; }
    image = XGetImage(display, root, region.x, region.y, (unsigned int)region.width,
                      (unsigned int)region.height, AllPlanes, ZPixmap);
    if (!image || x_error || !encode_png(image, max_side, &png)) { status = cancelled ? 2 : 1; goto cleanup; }
    if (cancelled) { status = 2; goto cleanup; }
    /* Do not expose a partial PNG on capture/encoding/size failure. */
    if (fwrite(png.data, 1, png.length, stdout) != png.length || fflush(stdout) != 0) status = 1;
cleanup:
    if (image) XDestroyImage(image);
    free(png.data);
    XCloseDisplay(display);
    if (status == 1) fputs("capture unavailable\n", stderr);
    return status;
}
