package io.github.kbirger.clauderc.spike

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.unifiedpush.android.connector.UnifiedPush

// The VAPID public key of the spike sender. The private half never leaves the sender.
private const val VAPID_PUBLIC_KEY =
    "BCS_dWg20cp_RTLPRNc1zZWw4i2Kch0h1PqsZMRONQ8I1fpr7hokhMrcarIiRTeM6eiUDZAD30-9o9M1396PftA"

class MainActivity : Activity() {
    private lateinit var status: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        status = TextView(this).apply { setTextIsSelectable(true) }
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 200, 32, 200)
            addView(TextView(this@MainActivity).apply { text = "Build 3" })
            addView(button("Register with the embedded FCM distributor") { register() })
            addView(button("Share the subscription") { share() })
            addView(button("Refresh") { refresh() })
            addView(status)
        }
        setContentView(ScrollView(this).apply { addView(layout) })
        refresh()
    }

    private val ticker = android.os.Handler(android.os.Looper.getMainLooper())
    private val tick = object : Runnable {
        override fun run() {
            refresh()
            ticker.postDelayed(this, 2000)
        }
    }

    override fun onResume() {
        super.onResume()
        ticker.post(tick)
    }

    override fun onPause() {
        ticker.removeCallbacks(tick)
        super.onPause()
    }

    private fun button(label: String, action: () -> Unit) =
        Button(this).apply {
            text = label
            setOnClickListener { action() }
        }

    private fun register() {
        SpikeStore.log(this, "register tapped")
        try {
            val all = UnifiedPush.getDistributors(this)
            SpikeStore.log(this, "distributors: $all (this app is $packageName)")
            UnifiedPush.saveDistributor(this, packageName)
            UnifiedPush.register(this, vapid = VAPID_PUBLIC_KEY)
            SpikeStore.log(this, "register sent, saved distributor: ${UnifiedPush.getSavedDistributor(this)}")
        } catch (error: Exception) {
            SpikeStore.log(this, "register threw: $error")
        }
        refresh()
    }

    private fun share() {
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, SpikeStore.subscription(this@MainActivity))
        }
        startActivity(Intent.createChooser(send, "Share the subscription"))
    }

    private fun refresh() {
        status.text = "Distributor: ${UnifiedPush.getAckDistributor(this)}\n\nSubscription:\n" +
            SpikeStore.subscription(this) + "\n\nLog:\n" + SpikeStore.logText(this)
    }
}
